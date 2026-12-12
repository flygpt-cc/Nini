/**
 * 「N 个问题待回答」重开入口的装配层：读 store、决定可见性、补一次待答列表。
 *
 * 为什么需要它：决策卡是**内联**的（对话流里那个 tool 调用的位置），用户滚走
 * 之后就再也找不到它了。入口只做两件事：告诉用户还有几个问题在等，点一下把
 * 最早的卡片展开并滚进视野（`expandQuestion` 的 tick 由卡片消费）。
 *
 * 能力位缺席（老 daemon）时整条入口不渲染 —— 判据在
 * `lib/question.ts#questionDockView`，这里只负责把它画出来。
 *
 * 顺便负责「打开会话 / 重连后补一次 `GET /api/questions`」：reload 之前就已经
 * 待答的卡不会再有 `question.requested` 帧，只能靠这一次读补齐（单飞在 store）。
 */

import { useEffect } from 'react';

import { hasQuestionCapability, questionDockView } from '../lib/question';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { QuestionReopenEntry } from './QuestionReopen';

export function QuestionDock() {
  useLang();
  const capabilities = useStore((state) => state.server?.capabilities);
  const sessionId = useStore((state) => state.activeSessionId);
  const transport = useStore((state) => state.transport);
  const status = useStore((state) => state.status);
  const questions = useStore((state) => state.questions);
  const expandQuestion = useStore((state) => state.expandQuestion);
  const refreshQuestions = useStore((state) => state.refreshQuestions);

  const view = questionDockView({ capabilities, sessionId, pending: questions });
  const capable = hasQuestionCapability(capabilities);

  // 只对**声明了** `questions` 能力的服务发：老 daemon 没有这条路由。
  useEffect(() => {
    if (!capable || !sessionId || !transport) return;
    void refreshQuestions(sessionId);
  }, [capable, refreshQuestions, sessionId, status, transport]);

  if (!view) return null;
  return <QuestionReopenEntry count={view.count} onExpand={() => expandQuestion(view.headId)} />;
}
