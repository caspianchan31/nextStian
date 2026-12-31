import { ApiError } from './api';

export type SaveFailure =
  | { kind: 'conflict'; currentVersion?: number }
  | { kind: 'blocks_disabled' }
  /* `uncertain`: the write may have happened, only the answer is missing. */
  | { kind: 'blocked'; message: string; uncertain?: true }
  | { kind: 'other'; message: string };

/** Why a write from the editor was refused. The server decides; this only words it for the writer. */
export function describeSaveFailure(error: unknown): SaveFailure {
  /* `fetch` rejects with a TypeError when the request never got an answer. */
  if (error instanceof TypeError) return { kind: 'blocked', message: '网络中断', uncertain: true };
  if (!(error instanceof ApiError)) return { kind: 'other', message: (error as Error).message };
  if (error.body.error === 'version_conflict') return { kind: 'conflict', currentVersion: error.body.currentVersion };
  if (error.body.blockEditor === 'disabled') return { kind: 'blocks_disabled' };
  if (error.status === 401) return { kind: 'blocked', message: '登录已失效，请在另一个标签页重新登录' };
  if (error.status === 403) return { kind: 'blocked', message: '你没有这项操作的权限，权限可能刚被收回' };
  if (error.status === 404) return { kind: 'blocked', message: '页面已删除，或你已经看不到它' };
  if (error.status >= 500) {
    return { kind: 'other', message: `服务器暂时出错（${error.status}），不确定这次操作是否生效。本标签页里未保存的内容还在，请稍后刷新确认。` };
  }
  return { kind: 'other', message: error.message };
}
