/** Questions between the open tabs of one app: only a tab that is still open can answer. */

/** How long a question waits for a tab that doesn't answer. */
export const TAB_ANSWER_WAIT_MS = 300;

export interface OtherTabs<Answer> {
  /** What the other open tabs answer. Comes back at once when there is none, or when the browser has no channel. */
  ask(question: string): Promise<Answer[]>;
  close(): void;
}

type Content<Answer> =
  | { kind: 'hello' | 'here' | 'bye' }
  | { kind: 'ask'; id: string; question: string }
  | { kind: 'answer'; id: string; answer: Answer | null };
type Message<Answer> = Content<Answer> & { from: string };

/** `answer` returns null when this tab has nothing to say to a question. */
export function openOtherTabs<Answer>(win: Window, name: string, answer: (question: string) => Answer | null): OtherTabs<Answer> {
  const Channel = (win as Window & { BroadcastChannel?: typeof BroadcastChannel }).BroadcastChannel;
  const self = `${Date.now()}-${Math.random()}`;
  const others = new Set<string>();
  const waiting = new Map<string, { answers: Answer[]; left: Set<string>; done: () => void }>();
  let channel: BroadcastChannel | null = null;
  let asked = 0;

  const send = (message: Content<Answer>) => {
    try {
      channel?.postMessage({ ...message, from: self });
    } catch {
      // A closed channel: nobody hears it
    }
  };
  const heardFrom = (question: { left: Set<string>; done: () => void }, tab: string) => {
    question.left.delete(tab);
    if (question.left.size === 0) question.done();
  };
  const onMessage = (event: MessageEvent) => {
    const message = event.data as Message<Answer> | null;
    if (!message || typeof message !== 'object' || typeof message.from !== 'string') return;
    if (message.kind === 'bye') {
      others.delete(message.from);
      for (const question of waiting.values()) heardFrom(question, message.from);
      return;
    }
    others.add(message.from);
    if (message.kind === 'hello') send({ kind: 'here' });
    if (message.kind === 'ask') send({ kind: 'answer', id: message.id, answer: answer(message.question) });
    if (message.kind === 'answer') {
      const question = waiting.get(message.id);
      if (!question) return;
      if (message.answer !== null) question.answers.push(message.answer);
      heardFrom(question, message.from);
    }
  };
  // A page the browser keeps for the Back button is not open, and can't answer
  const onPageHide = () => send({ kind: 'bye' });
  const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) send({ kind: 'hello' }); };

  try {
    channel = Channel ? new Channel(name) : null;
  } catch {
    channel = null;
  }
  if (channel) {
    channel.onmessage = onMessage;
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('pageshow', onPageShow);
    send({ kind: 'hello' });
  }

  return {
    async ask(question) {
      if (!channel || others.size === 0) return [];
      const id = `${self}-${++asked}`;
      const answers: Answer[] = [];
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, TAB_ANSWER_WAIT_MS);
        waiting.set(id, { answers, left: new Set(others), done: () => { clearTimeout(timer); resolve(); } });
        send({ kind: 'ask', id, question });
      });
      waiting.delete(id);
      return answers;
    },
    close() {
      send({ kind: 'bye' });
      win.removeEventListener('pagehide', onPageHide);
      win.removeEventListener('pageshow', onPageShow);
      channel?.close();
      channel = null;
    }
  };
}
