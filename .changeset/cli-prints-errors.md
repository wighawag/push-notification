---
'@push-notification/cli': patch
---

The CLI prints the server's errors and warnings on stderr. It printed none: a push service refusing every push left no trace. `createNodeServer` stays silent unless named-logs is hooked.
