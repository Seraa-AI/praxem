'use client'

import { useAction, useActionValue } from '@ai-runtime/react'
import { useState } from 'react'
import type { TaskStackActions } from '@/server/runtime'
import type { Task } from '@/server/store'

export default function Page() {
  const [title, setTitle] = useState('')
  const tasks = useActionValue<TaskStackActions, 'listTasks'>('listTasks', undefined)
  const addTask = useAction<TaskStackActions, 'addTask'>('addTask')
  const completeTask = useAction<TaskStackActions, 'completeTask'>('completeTask')
  const deleteTask = useAction<TaskStackActions, 'deleteTask'>('deleteTask')

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!title.trim()) return
    await addTask.run({ title: title.trim() })
    setTitle('')
    tasks.refetch()
  }

  const mutate = async (work: Promise<unknown>) => {
    await work
    tasks.refetch()
  }

  return (
    <main>
      <h1>TaskStack</h1>
      <p className="sub">Every action here is callable by your UI and by a model.</p>

      <form onSubmit={submit}>
        <input
          type="text"
          value={title}
          placeholder="What needs doing?"
          onChange={(event) => setTitle(event.target.value)}
        />
        <button type="submit" disabled={addTask.isPending}>
          {addTask.isPending ? 'Adding…' : 'Add'}
        </button>
      </form>

      {tasks.error ? <p className="error">{tasks.error.message}</p> : null}
      {tasks.isLoading && !tasks.data ? <p className="sub">Loading…</p> : null}

      <ul>
        {(tasks.data ?? []).map((task: Task) => (
          <li key={task.id}>
            <input
              type="checkbox"
              checked={task.done}
              onChange={() => mutate(completeTask.run({ id: task.id, done: !task.done }))}
            />
            <span className={task.done ? 'done' : undefined}>{task.title}</span>
            <span className="spacer" />
            <button onClick={() => mutate(deleteTask.run({ id: task.id }))}>Delete</button>
          </li>
        ))}
      </ul>
    </main>
  )
}
