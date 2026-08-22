export interface Task {
  id: string
  title: string
  done: boolean
  createdAt: string
}

/** In-memory store — swap for a real database once the framework API settles. */
const tasks = new Map<string, Task>()
let counter = 0

export const store = {
  list(): Task[] {
    return [...tasks.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  },
  add(title: string): Task {
    const task: Task = {
      id: `task_${++counter}`,
      title,
      done: false,
      createdAt: new Date().toISOString(),
    }
    tasks.set(task.id, task)
    return task
  },
  setDone(id: string, done: boolean): Task {
    const task = tasks.get(id)
    if (!task) throw new Error(`No task with id ${id}`)
    task.done = done
    return task
  },
  remove(id: string): { id: string } {
    if (!tasks.delete(id)) throw new Error(`No task with id ${id}`)
    return { id }
  },
}
