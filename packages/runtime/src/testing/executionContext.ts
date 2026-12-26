/** Webhook 的分发本身就在 waitUntil 里，处理器还可以追加后台任务。 */
export function createExecutionContext(): ExecutionContext & { flush(): Promise<void> } {
  const pending: Promise<unknown>[] = []
  let failure: { reason: unknown } | undefined
  return {
    waitUntil(p: Promise<unknown>) {
      // 注册时就接住拒绝，父任务可能还没结束。等所有写入完成再报首错。
      pending.push(Promise.resolve(p).catch((reason) => { failure ??= { reason } }))
    },
    passThroughOnException() {},
    props: {},
    async flush() {
      try {
        for (let round = 0; pending.length; round++) {
          if (round >= 100) throw new Error('waitUntil 追加任务超过 100 轮，无法确认任务已完成')
          await Promise.all(pending.splice(0))
        }
        if (failure) throw failure.reason
      } finally {
        failure = undefined
      }
    },
  } as unknown as ExecutionContext & { flush(): Promise<void> }
}
