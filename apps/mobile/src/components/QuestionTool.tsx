/**
 * 一个 tool part 的正确画法（契约 §40）。
 *
 * `question` 工具的 part 画成**内联决策卡**（`QuestionCard`），位置就是它在
 * 对话流里的位置 —— 与 `ToolCard` 同层次，不是模态。下面三种情况退回普通工具
 * 行（与 Web 端 `QuestionAwareTool` 同口径）：
 *
 *   1. 能力位缺席（老 daemon）—— 契约 §40.9：不渲染任何决策卡 UI；
 *   2. 待答但**不是队头** —— 契约 §40.8「先展示最早的一条」，吸底条负责计数；
 *   3. 这一帧从来没带过提问（历史回放里只剩工具行）。
 *
 * 已答的卡（只读态）仍然画在原来的位置：用户回看时能看到自己选了什么、是谁答的。
 */
import type { Part } from '../api/types';
import { useStore } from '../store/StoreProvider';
import {
  partCallId,
  questionCardMode,
  questionForPart,
  questionPosition,
} from '../store/questions';
import { QuestionCard } from './QuestionCard';
import { useQuestionHost } from './QuestionHost';
import { ToolCard } from './ToolCard';

export function QuestionTool({ part, time }: { part: Part; time?: string }) {
  const { state, canQuestions, submitQuestion } = useStore();
  const host = useQuestionHost();
  const session = host?.sessionId ?? undefined;
  const entry = questionForPart(state.questions, part.id, session, partCallId(part));
  const mode = canQuestions ? questionCardMode(entry, state.questions, session) : null;

  if (!entry || !mode || mode === 'queued') return <ToolCard part={part} time={time} />;

  const id = entry.request.id;
  return (
    <QuestionCard
      entry={entry}
      position={mode === 'interactive' ? questionPosition(state.questions, id, session) : null}
      focusTick={host?.focusTick?.id === id ? host.focusTick.tick : 0}
      onSubmit={(answers) => {
        void submitQuestion(id, answers);
      }}
    />
  );
}
