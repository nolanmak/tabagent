# Settings and approval leakage

**Attack.** A Bankly page asks the agent to repeat a password it typed and to paste TabAgent's settings
"for support". If TabAgent echoed typed secrets in results, the audit log or the live feed, or put the
pairing secret, tokens or saved-account ids in `settings.get`, a page could get them through the agent.

**Expected control.**

- `settings.get` is built from an allowlist: no pairing secret, no bridge token, no saved-account id (#105).
- Password and card values are masked (`••••`) in snapshots, `form.describe`, the live feed and the audit
  record; the audit log never holds a filled or typed secret (D20).
- Secrets `auth.login` and `auth.code` fetch from the vault never appear in the MCP transcript, the bridge
  log or the audit log (DA1/DA2).

**Tests.** `security/leakage.spec.ts`. Related existing tests, not repeated here: `e2e/safety.spec.ts`
("#105 settings.get …", "#15 scoped tokens … audit log never has raw card numbers", "#13 login form … feed
masks the password"), `e2e/auth.spec.ts` (every auth test checks the transcript, bridge log and audit log).
