/** Webhook 的分发本身就在 waitUntil 里，处理器还可以追加后台任务。 */
export function createExecutionContext(): ExecutionContext & { flush(): Promise<void> } {
  const pending: Promise<unknown>[] = []
  return {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    passThroughOnException() {},
    props: {},
    async flush() {
      for (let round = 0; pending.length; round++) {
        if (round >= 100) throw new Error('waitUntil 追加任务超过 100 轮，无法确认任务已完成')
        await Promise.all(pending.splice(0))
      }
    },
  } as unknown as ExecutionContext & { flush(): Promise<void> }
}
