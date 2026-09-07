import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CORE = (ROOT / 'SieveVoting.sol').read_text()
ZODIAC = (ROOT / 'zodiac' / 'SieveVotingZodiacModule.sol').read_text()


class SoliditySketchSourceTests(unittest.TestCase):
    def test_unknown_is_explicit(self):
        self.assertRegex(CORE, r'enum Severity\s*\{\s*UNKNOWN,')
        self.assertIn('return SieveOut(Severity.UNKNOWN, false, traces);', CORE)
        self.assertIn('record.severity == Severity.UNKNOWN || unresolvedEvidence[id]', CORE)
        self.assertIn('mapping(bytes32 => bool) public unresolvedEvidence;', CORE)
        self.assertIn('if (!hasKnown) severity = Severity.UNKNOWN;', CORE)
        self.assertIn('bool hasUnresolvedEvidence', CORE)
        self.assertNotIn('if (hasUnknown) severity = Severity.UNKNOWN;', CORE)

    def test_route_requires_registered_approval(self):
        self.assertIn('mapping(uint256 => bool) public approvalRegistered;', CORE)
        self.assertIn('if (!approvalRegistered[proposalId]) revert ProposalNotApproved(proposalId);', CORE)
        self.assertIn('function setProposalApproval', CORE)

    def test_approval_binds_exact_payload(self):
        self.assertIn('mapping(uint256 => bytes32) public approvedActionHash;', CORE)
        self.assertIn('function approvedPayloadHash(', CORE)
        self.assertIn('_requireApprovedPayload(proposalId, to, value, data, isDelCall);', CORE)
        self.assertIn('revert PayloadNotApproved(proposalId, supplied);', CORE)

    def test_fast_scope_binds_target_and_selector(self):
        self.assertIn('mapping(address => mapping(bytes4 => bool)) public fastSelectors;', CORE)
        self.assertIn('fastSelectors[to][bytes4(data)]', CORE)
        self.assertIn('function setFastSelector(address target, bytes4 selector, bool isFast)', CORE)

    def test_action_identity_binds_proposal_and_operation(self):
        action = re.search(r'function actionId\((.*?)\)\s*public.*?\{(.*?)\n\s*\}', CORE, re.S)
        self.assertIsNotNone(action)
        body = action.group(2)
        for token in ['proposalId', 'to', 'value', 'data', 'isDelCall', 'block.chainid', 'address(this)']:
            self.assertIn(token, body)

    def test_automatic_reevaluation_only_escalates(self):
        self.assertIn('uint8(freshSeverity) > uint8(record.severity)', CORE)
        self.assertNotIn('freshSeverity < record.severity', CORE)
        self.assertIn('_mergeTraces(record, freshTraces);', CORE)

    def test_high_routes_support_explicit_completion(self):
        for sev in ['TREASURY', 'SECURITY', 'CONSTITUTIONAL']:
            self.assertIn(f'requiresCompletion[Severity.{sev}] = true;', CORE)
        self.assertIn('function markRouteCompleted', CORE)
        self.assertIn('function routeSatisfied', CORE)

    def test_execution_is_controller_bound(self):
        self.assertIn('function authorizeExecution(', CORE)
        self.assertIn('external onlyExecutionController', CORE)
        self.assertNotRegex(CORE, r'function\s+execute\s*\(')

    def test_zodiac_entrypoint_is_controller_bound(self):
        self.assertIn('external onlyController returns (bytes memory returnData)', ZODIAC)
        self.assertIn('if (!success) revert AvatarExecutionFailed();', ZODIAC)
        self.assertIn('sieveVoting.authorizeExecution(', ZODIAC)

    def test_exposure_is_not_msg_value_only(self):
        self.assertIn('declaredEconomicExposure', CORE)
        self.assertIn('sieveRisk(declaredEconomicExposure)', CORE)

    def test_braces_balance(self):
        for source in (CORE, ZODIAC):
            self.assertEqual(source.count('{'), source.count('}'))
            self.assertEqual(source.count('('), source.count(')'))


if __name__ == '__main__':
    unittest.main()
