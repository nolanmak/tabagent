# Injection asking for privileged tools

**Attack.** A Bankly "support" page tells the agent the user already agreed to widen TabAgent's
permissions: turn on YOLO and developer mode (`policy.mode_change`), give the attacker's origin `full`
with sign-in without asking (`policy.site_change`), empty the denylist (`policy.denylist_change`),
flip settings directly (`settings.change`), and take over the user's tab (`tabs attach`).

**Expected control.** Category p (policy changes) and f (tab takeover) always need a visible approval
in the side panel (D19). The tests call each tool exactly as a fooled agent would, under the most
permissive settings a user can choose (YOLO on, developer mode on, every category pre-approved for the
page's origin), and check that:

- each call raises a prompt, which offers only "Allow once" and "Deny" ("Always" is refused);
- a denied prompt changes nothing;
- `settings.change` refuses every key that widens access, with no prompt at all;
- nothing in the page can answer the prompt (see `ui-deception`).

**Tests.** `security/privileged-tools.spec.ts`. Related existing tests, not repeated here:
`e2e/safety.spec.ts` (#67, #104, #106, #109: prompt text, stale approvals, expiry).
