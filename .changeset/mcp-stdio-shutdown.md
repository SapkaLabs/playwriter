---
'playwriter': patch
---

Fix a Windows crash when an MCP client closes its input pipe after a request. The server now lets the pipe close normally while keeping the existing cleanup deadline.
