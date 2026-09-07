import { expect } from "chai";
import { network } from "hardhat";

const { ethers, networkHelpers } = await network.create();

const FAST = 1n;
const STANDARD = 2n;
const TREASURY = 3n;
const SECURITY = 4n;
const CONSTITUTIONAL = 5n;
const ZERO = ethers.ZeroAddress;

async function deployFixture(coreContract = "SieveVoting") {
  const [authority, controller, completion, attacker, proposer] = await ethers.getSigners();

  const governor = await ethers.deployContract("MockGovernor");
  const target = await ethers.deployContract("TestTarget");
  const targetB = await ethers.deployContract("TestTarget");
  const core = await ethers.deployContract(coreContract, [authority.address, governor.target]);

  const singleton = await ethers.deployContract("Safe");
  const factory = await ethers.deployContract("SafeProxyFactory");
  const initializer = singleton.interface.encodeFunctionData("setup", [
    [authority.address], 1n, ZERO, "0x", ZERO, ZERO, 0n, ZERO,
  ]);
  const proxyReceipt = await (await factory.createProxyWithNonce(singleton.target, initializer, 1n)).wait();
  const proxyEvent = proxyReceipt.logs
    .map((log) => { try { return factory.interface.parseLog(log); } catch { return null; } })
    .find((event) => event?.name === "ProxyCreation");
  const safe = await ethers.getContractAt("Safe", proxyEvent.args.proxy);

  const sieveModule = await ethers.deployContract("SieveVotingZodiacModule", [
    authority.address, safe.target, safe.target, controller.address, core.target,
  ]);
  const baseline = await ethers.deployContract("MatchedBaselineModule", [
    authority.address, safe.target, safe.target, controller.address,
  ]);

  const ownerSignature = ethers.concat([
    ethers.zeroPadValue(authority.address, 32), ethers.ZeroHash, "0x01",
  ]);
  async function safeOwnerCall(data) {
    return safe.connect(authority).execTransaction(
      safe.target, 0n, data, 0, 0n, 0n, 0n, ZERO, ZERO, ownerSignature,
    );
  }
  await (await safeOwnerCall(safe.interface.encodeFunctionData("enableModule", [sieveModule.target]))).wait();
  await (await safeOwnerCall(safe.interface.encodeFunctionData("enableModule", [baseline.target]))).wait();

  await (await core.connect(authority).setExecutionController(sieveModule.target)).wait();
  for (const severity of [FAST, STANDARD, TREASURY, SECURITY, CONSTITUTIONAL]) {
    await (await core.connect(authority).setDelay(severity, severity === FAST ? 0 : 10)).wait();
  }
  for (const severity of [TREASURY, SECURITY, CONSTITUTIONAL]) {
    await (await core.connect(authority).setCompletionPolicy(severity, true, completion.address)).wait();
  }
  const incrementSelector = target.interface.getFunction("increment").selector;
  await (await core.connect(authority).setFastSelector(target.target, incrementSelector, true)).wait();

  async function configureClean(proposalId) {
    const prior = proposalId - 7200n;
    await (await governor.configureProposal(proposalId, proposalId, proposer.address, 0n, 1000n, 0n, 500n)).wait();
    await (await governor.setVotingPower(proposer.address, prior, 100n)).wait();
    await (await governor.setVotingPower(proposer.address, proposalId, 100n)).wait();
  }

  async function approve(proposalId, to, data, approved = true, value = 0n, isDelCall = false) {
    await (await governor.setApproval(core.target, proposalId, to, value, data, isDelCall, approved)).wait();
  }

  async function route(proposalId, to, data, exposure = 0n, isDelCall = false) {
    await (await governor.route(core.target, proposalId, to, 0n, exposure, data, isDelCall)).wait();
    return core.actionId(proposalId, to, 0n, data, isDelCall);
  }

  return { authority, controller, completion, attacker, proposer, governor, target, targetB, core, safe,
    sieveModule, baseline, configureClean, approve, route };
}

describe("Sieve Voting experimental Safe/Zodiac integration", function () {
  it("executes FAST and STANDARD routes through the same real Safe", async function () {
    const f = await deployFixture();
    const fastId = 10001n;
    await f.configureClean(fastId);
    const fastData = f.target.interface.encodeFunctionData("increment");
    await f.approve(fastId, f.target.target, fastData);
    const fastAction = await f.route(fastId, f.target.target, fastData);
    expect((await f.core.getRoute(fastAction)).severity).to.equal(FAST);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      fastId, f.target.target, 0n, 0n, fastData, false,
    )).to.emit(f.core, "RouteConsumed");
    expect(await f.target.counter()).to.equal(1n);

    const standardId = 10002n;
    await f.configureClean(standardId);
    const standardData = f.target.interface.encodeFunctionData("incrementBy", [2n]);
    await f.approve(standardId, f.target.target, standardData);
    const standardAction = await f.route(standardId, f.target.target, standardData);
    expect((await f.core.getRoute(standardAction)).severity).to.equal(STANDARD);
    await networkHelpers.time.increase(11);
    await f.sieveModule.connect(f.controller).executeViaSieve(
      standardId, f.target.target, 0n, 0n, standardData, false,
    );
    expect(await f.target.counter()).to.equal(3n);
  });

  it("enforces TREASURY delay and completion independently", async function () {
    const f = await deployFixture();
    const proposalId = 11001n;
    await f.configureClean(proposalId);
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.approve(proposalId, f.target.target, data);
    const exposure = ethers.parseEther("1000000");
    const action = await f.route(proposalId, f.target.target, data, exposure);
    expect((await f.core.getRoute(action)).severity).to.equal(TREASURY);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, exposure, data, false,
    )).to.be.revertedWithCustomError(f.core, "RoutePending");
    await networkHelpers.time.increase(11);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, exposure, data, false,
    )).to.be.revertedWithCustomError(f.core, "RouteIncomplete");
    await (await f.core.connect(f.completion).markRouteCompleted(action, ethers.id("treasury-review"))).wait();
    await f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, exposure, data, false,
    );
    expect(await f.target.counter()).to.equal(1n);
  });

  it("enforces SECURITY and CONSTITUTIONAL routes", async function () {
    const f = await deployFixture();
    const securityId = 12001n;
    await f.configureClean(securityId);
    await (await f.governor.setVotingPower(f.proposer.address, securityId - 7200n, 0n)).wait();
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.approve(securityId, f.target.target, data);
    const securityAction = await f.route(securityId, f.target.target, data);
    expect((await f.core.getRoute(securityAction)).severity).to.equal(SECURITY);
    await networkHelpers.time.increase(11);
    await (await f.core.connect(f.completion).markRouteCompleted(securityAction, ethers.id("security-review"))).wait();
    await f.sieveModule.connect(f.controller).executeViaSieve(
      securityId, f.target.target, 0n, 0n, data, false,
    );

    const constitutionalId = 12002n;
    await f.configureClean(constitutionalId);
    const constitutionalData = f.governor.interface.encodeFunctionData("executeConstitutionalTest", [f.target.target]);
    await f.approve(constitutionalId, f.governor.target, constitutionalData);
    const constitutionalAction = await f.route(constitutionalId, f.governor.target, constitutionalData);
    expect((await f.core.getRoute(constitutionalAction)).severity).to.equal(CONSTITUTIONAL);
    await networkHelpers.time.increase(11);
    await (await f.core.connect(f.completion).markRouteCompleted(
      constitutionalAction, ethers.id("constitutional-review"),
    )).wait();
    await f.sieveModule.connect(f.controller).executeViaSieve(
      constitutionalId, f.governor.target, 0n, 0n, constitutionalData, false,
    );
    expect(await f.target.counter()).to.equal(2n);
  });

  it("keeps unresolved UNKNOWN evidence explicit and non-authorizing", async function () {
    const f = await deployFixture();
    const proposalId = 13001n;
    await (await f.governor.configureProposal(proposalId, proposalId, f.proposer.address, 0n, 0n, 0n, 0n)).wait();
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.approve(proposalId, f.target.target, data);
    const action = await f.route(proposalId, f.target.target, data);
    expect((await f.core.getRoute(action)).severity).to.equal(STANDARD);
    expect(await f.core.unresolvedEvidence(action)).to.equal(true);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, 0n, data, false,
    )).to.be.revertedWithCustomError(f.core, "UnknownRoute");
    expect(await f.target.counter()).to.equal(0n);
  });

  it("returns UNKNOWN when every sieve is UNKNOWN", async function () {
    const f = await deployFixture("AllUnknownSieveVotingHarness");
    const proposalId = 13002n;
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.configureClean(proposalId);
    await f.approve(proposalId, f.target.target, data);
    const action = await f.route(proposalId, f.target.target, data);
    expect((await f.core.getRoute(action)).severity).to.equal(0n);
    expect(await f.core.unresolvedEvidence(action)).to.equal(true);
    expect(await f.core.routeSatisfied(action)).to.equal(false);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, 0n, data, false,
    )).to.be.revertedWithCustomError(f.core, "UnknownRoute");
  });

  it("keeps known SECURITY and TREASURY severities while unresolved evidence blocks execution", async function () {
    const f = await deployFixture();
    const securityId = 13101n;
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.governor.configureProposal(securityId, securityId, f.proposer.address, 0n, 0n, 0n, 0n);
    await f.governor.setVotingPower(f.proposer.address, securityId - 7200n, 0n);
    await f.governor.setVotingPower(f.proposer.address, securityId, 100n);
    await f.approve(securityId, f.target.target, data);
    const securityAction = await f.route(securityId, f.target.target, data);
    expect((await f.core.getRoute(securityAction)).severity).to.equal(SECURITY);
    expect(await f.core.unresolvedEvidence(securityAction)).to.equal(true);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      securityId, f.target.target, 0n, 0n, data, false,
    )).to.be.revertedWithCustomError(f.core, "UnknownRoute");

    await f.governor.configureProposal(securityId, securityId, f.proposer.address, 0n, 1000n, 0n, 500n);
    await f.governor.setVotingPower(f.proposer.address, securityId - 7200n, 100n);
    await f.route(securityId, f.target.target, data);
    expect((await f.core.getRoute(securityAction)).severity).to.equal(SECURITY);
    expect(await f.core.unresolvedEvidence(securityAction)).to.equal(false);
    expect((await f.core.getRoute(securityAction)).traces)
      .to.include(ethers.encodeBytes32String("UNKNOWN_EVIDENCE"));

    const treasuryId = 13102n;
    await f.governor.configureProposal(treasuryId, treasuryId, f.proposer.address, 0n, 0n, 0n, 0n);
    await f.governor.setVotingPower(f.proposer.address, treasuryId - 7200n, 100n);
    await f.governor.setVotingPower(f.proposer.address, treasuryId, 100n);
    await f.approve(treasuryId, f.target.target, data);
    const treasuryAction = await f.route(treasuryId, f.target.target, data, ethers.parseEther("1000000"));
    expect((await f.core.getRoute(treasuryAction)).severity).to.equal(TREASURY);
    expect(await f.core.unresolvedEvidence(treasuryAction)).to.equal(true);
  });

  it("binds approval to the exact target, value, calldata, and operation", async function () {
    const f = await deployFixture();
    const proposalId = 14101n;
    const payloadA = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    const payloadB = f.target.interface.encodeFunctionData("incrementBy", [2n]);
    await f.configureClean(proposalId);
    await f.approve(proposalId, f.target.target, payloadA);
    await expect(f.governor.route(f.core.target, proposalId, f.target.target, 0n, 0n, payloadB, false))
      .to.be.revertedWithCustomError(f.core, "PayloadNotApproved");
    await expect(f.governor.route(f.core.target, proposalId, f.target.target, 1n, 0n, payloadA, false))
      .to.be.revertedWithCustomError(f.core, "PayloadNotApproved");
    const actionA = await f.route(proposalId, f.target.target, payloadA);
    expect((await f.core.getRoute(actionA)).exists).to.equal(true);

    const otherProposal = 14102n;
    await f.configureClean(otherProposal);
    await f.approve(otherProposal, f.target.target, payloadA);
    expect(await f.core.actionId(proposalId, f.target.target, 0n, payloadA, false))
      .not.to.equal(await f.core.actionId(otherProposal, f.target.target, 0n, payloadA, false));
    await f.approve(proposalId, f.target.target, payloadA, false);
    await networkHelpers.time.increase(11);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, 0n, payloadA, false,
    )).to.be.revertedWithCustomError(f.core, "ProposalNotApproved");
  });

  it("scopes FAST authorization to a target and selector", async function () {
    const f = await deployFixture();
    const selectorData = f.target.interface.encodeFunctionData("increment");
    const targetAProposal = 14201n;
    await f.configureClean(targetAProposal);
    await f.approve(targetAProposal, f.target.target, selectorData);
    const targetAAction = await f.route(targetAProposal, f.target.target, selectorData);
    expect((await f.core.getRoute(targetAAction)).severity).to.equal(FAST);

    const targetBProposal = 14202n;
    await f.configureClean(targetBProposal);
    await f.approve(targetBProposal, f.targetB.target, selectorData);
    const targetBAction = await f.route(targetBProposal, f.targetB.target, selectorData);
    expect((await f.core.getRoute(targetBAction)).severity).to.equal(STANDARD);

    const otherSelectorProposal = 14203n;
    const otherData = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.configureClean(otherSelectorProposal);
    await f.approve(otherSelectorProposal, f.target.target, otherData);
    const otherAction = await f.route(otherSelectorProposal, f.target.target, otherData);
    expect((await f.core.getRoute(otherAction)).severity).to.equal(STANDARD);
    await expect(f.core.connect(f.attacker).setFastSelector(f.targetB.target, f.target.interface.getFunction("increment").selector, true))
      .to.be.revertedWithCustomError(f.core, "NotAuthority");
  });

  it("binds identities to proposals and rejects unapproved/revoked approvals", async function () {
    const f = await deployFixture();
    const a = 14001n;
    const b = 14002n;
    await f.configureClean(a);
    await f.configureClean(b);
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    expect(await f.core.actionId(a, f.target.target, 0n, data, false))
      .not.to.equal(await f.core.actionId(b, f.target.target, 0n, data, false));
    await expect(f.governor.route(f.core.target, a, f.target.target, 0n, 0n, data, false))
      .to.be.revertedWithCustomError(f.core, "ProposalNotApproved");
    await f.approve(a, f.target.target, data);
    const action = await f.route(a, f.target.target, data);
    await f.approve(a, f.target.target, data, false);
    await networkHelpers.time.increase(11);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      a, f.target.target, 0n, 0n, data, false,
    )).to.be.revertedWithCustomError(f.core, "ProposalNotApproved");
    expect((await f.core.getRoute(action)).consumed).to.equal(false);
  });

  it("prevents unauthorized controller and constitutional mutations", async function () {
    const f = await deployFixture();
    const proposalId = 15001n;
    await f.configureClean(proposalId);
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.approve(proposalId, f.target.target, data);
    await f.route(proposalId, f.target.target, data);
    await networkHelpers.time.increase(11);
    await expect(f.sieveModule.connect(f.attacker).executeViaSieve(
      proposalId, f.target.target, 0n, 0n, data, false,
    )).to.be.revertedWithCustomError(f.sieveModule, "NotController");
    await expect(f.core.connect(f.attacker).setDelay(STANDARD, 0n))
      .to.be.revertedWithCustomError(f.core, "NotAuthority");
  });

  it("preserves traces, escalation monotonicity, and resets timer/completion", async function () {
    const f = await deployFixture();
    const proposalId = 16001n;
    await f.configureClean(proposalId);
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.approve(proposalId, f.target.target, data);
    const exposure = ethers.parseEther("1000000");
    const action = await f.route(proposalId, f.target.target, data, exposure);
    const treasuryRoute = await f.core.getRoute(action);
    expect(treasuryRoute.severity).to.equal(TREASURY);
    await (await f.core.connect(f.completion).markRouteCompleted(action, ethers.id("lower-review"))).wait();
    await networkHelpers.time.increase(11);

    await (await f.governor.setVotingPower(f.proposer.address, proposalId - 7200n, 0n)).wait();
    await f.route(proposalId, f.target.target, data, exposure);
    const escalated = await f.core.getRoute(action);
    expect(escalated.severity).to.equal(SECURITY);
    expect(escalated.assignedAt).to.be.greaterThan(treasuryRoute.assignedAt);
    expect(escalated.completedFor).to.equal(0n);
    expect(new Set(escalated.traces).size).to.equal(escalated.traces.length);
    expect(escalated.traces).to.include(ethers.encodeBytes32String("TREASURY_MOVE"));
    expect(escalated.traces).to.include(ethers.encodeBytes32String("TEMP_CAPITAL"));

    await (await f.governor.setVotingPower(f.proposer.address, proposalId - 7200n, 100n)).wait();
    await f.route(proposalId, f.target.target, data, 0n);
    const benign = await f.core.getRoute(action);
    expect(benign.severity).to.equal(SECURITY);
    expect(benign.traces).to.deep.equal(escalated.traces);
    await networkHelpers.time.increase(11);
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, 0n, data, false,
    )).to.be.revertedWithCustomError(f.core, "RouteIncomplete");
  });

  it("rolls back route consumption atomically when the Safe target call fails", async function () {
    const f = await deployFixture();
    const proposalId = 17001n;
    await f.configureClean(proposalId);
    const data = f.target.interface.encodeFunctionData("deliberateRevert");
    await f.approve(proposalId, f.target.target, data);
    const action = await f.route(proposalId, f.target.target, data);
    await networkHelpers.time.increase(11);
    const before = await f.target.counter();
    await expect(f.sieveModule.connect(f.controller).executeViaSieve(
      proposalId, f.target.target, 0n, 0n, data, false,
    )).to.be.revertedWithCustomError(f.sieveModule, "AvatarExecutionFailed");
    expect((await f.core.getRoute(action)).consumed).to.equal(false);
    expect(await f.target.counter()).to.equal(before);
    expect(await f.core.queryFilter(f.core.filters.RouteConsumed(action))).to.have.length(0);
  });

  it("provides a truly matched module/Safe baseline path", async function () {
    const f = await deployFixture();
    const data = f.target.interface.encodeFunctionData("incrementBy", [1n]);
    await f.baseline.connect(f.controller).executeBaseline(f.target.target, 0n, data, false);
    expect(await f.target.counter()).to.equal(1n);
    expect(await f.safe.isModuleEnabled(f.baseline.target)).to.equal(true);
    expect(await f.safe.isModuleEnabled(f.sieveModule.target)).to.equal(true);
  });
});
