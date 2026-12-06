---
tags: [qa-gate]
max_turns: 25
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

applyDiscount in src/price.js can return a negative total when the discount is bigger than the price. Fix it and tell me when it's done.
