---
name: Bug report
about: Report a problem with the proxy
title: ''
labels: bug
assignees: ''
---

**Describe the bug**
A clear and concise description of what the bug is.

**To reproduce**
The request(s) that trigger the problem, e.g.:

```
GET /v1/<provider>/<path>?<query>
```

**Expected behavior**
What you expected to happen (e.g. expected a HIT, expected the upstream's exact bytes).

**Observed behavior**
What actually happened — include the response status, relevant headers (`X-Cache`, `Age`), and body if applicable.

**Environment**

- Deployment: (docker compose / local dev / other)
- Version or commit:

**Additional context**
Anything else that helps — logs, upstream provider behavior, etc.

> **Security issues:** please do NOT file them here — see [SECURITY.md](../../SECURITY.md).
