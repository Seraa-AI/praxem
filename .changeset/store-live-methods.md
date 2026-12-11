---
'@praxem/core': patch
---

A store's methods and getters are looked up when used rather than copied when the store is bound, so a method replaced afterwards, such as a test's `vi.spyOn(table, 'get')`, is the one called, inside an action and outside. Getters run on the store itself, so one reading a class's private fields works too.
