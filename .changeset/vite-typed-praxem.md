---
'@praxem/vite': patch
---

`praxem({ praxem, onStart })` is generic in the app, so `onStart` is handed the runtime as typed as the one passed in, its runners included, and can pass it to code typed by that app.
