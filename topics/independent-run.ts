// The words that the two kinds of runs without a Feishu topic share: the runs of automation tasks in mode run (see Schedules.startRun) and
// the runs that a service asks for through the interface (see ApiRuns). Each run is a session of its own (see sessions/sessions.ts), and both
// say in the same words why one failed in the same case.

// The longest result that a schedule records for a run: the start of the final reply.
export const conclusionLimit = 2000;

// Why a run is stopped or fails.
export const blockedReason = 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止';
export const exitedReason = 'Agent 会话意外退出';
export const interruptedReason = 'Bridge 重启，这次运行中断了';
export const promptFailedReason = '任务没有发给 Agent';
export const restartFailedReason = 'Agent 退出后没能再启动';
