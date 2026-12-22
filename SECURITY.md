# Security policy

Please do not open a public issue for a vulnerability. Report it privately from the **Security** tab of this repository → **Report a vulnerability**.

Include what an attacker can do and the steps to reproduce it. Please test only against your own deployment.

Fixes go to `main`; there are no older versions to maintain. To get a fix, [update your deployment](docs/deploy.md#updating).

Known limits are listed in [the specification](docs/spec.md#not-there-yet). In particular, anyone who can create jobs can drive the workers they are addressed to; that is how okihai works, not a vulnerability.
