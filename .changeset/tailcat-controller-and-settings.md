---
"playwriter": minor
---

Run commands on a private Tailcat relay with `playwriter-tailcat execute --connection`. Controller startup now requires approval for custom relay maps and keeps transport credentials off the command line.

Connection settings distinguish a ready listener from a connected controller, support cancelling remote startup, and detect concurrent preference edits. Browser-wide connections limit concurrent tab attachments and report unavailable tabs. Transferred bundles require a trusted manifest digest before verification.
