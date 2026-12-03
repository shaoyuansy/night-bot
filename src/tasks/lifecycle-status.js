// Only task lifecycle changes. Cancellation commands, execution states and
// historical receipts keep their original vocabulary.
export const taskIsClosed = task => task?.status === 'closed' || task?.status === 'cancelled' || task?.control === 'cancelled'

export function projectTaskClosure(task) {
  if (!task || !taskIsClosed(task)) return task
  const closedAt = task.closedAt ?? task.cancelledAt
  const closeReason = task.closeReason ?? task.cancellationReason
  return {...task, status:'closed', closeKind:task.closeKind??'cancelled',
    ...closedAt!==undefined?{closedAt}:{}, ...closeReason!==undefined?{closeReason}:{}}
}
