---
'@praxem/core': patch
---

Actions in a plugin declared in its own `const`, such as a plugin in its own file, are typed like any other. An action there with no input schema had its input typed `any`, so calling it with nothing failed to compile, and one with no output schema had its output typed `any`, so mistakes with the result compiled. Both now come from the action: no input means it is called with nothing, and the output is what `execute` returns. Code that relied on that `any` may now report type errors it was hiding.
