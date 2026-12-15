"use client";

import { useState } from "react";
import { askManager } from "./askManager";

/**
 * A plain text box for giving the Manager directions, so the main way of
 * working is visible on the page rather than hidden behind the round button.
 * It feeds the same chat, so approvals still happen there.
 */
/** Requests the Manager can carry out today, so every suggestion actually works. */
const EXAMPLES = [
  "Show me my 10 best leads",
  "Find hair salons in Galway",
  "From now on, skip national chains",
  "How did this week go?",
];

export function AskManagerBox({ examples = EXAMPLES }: { examples?: string[] }) {
  const [text, setText] = useState("");

  function send(message: string) {
    if (!message.trim()) return;
    askManager(message);
    setText("");
  }

  return (
    <section className="panel ask-manager">
      <h2>Tell your AI Manager what to do</h2>
      <p className="muted">
        Write it the way you would say it. Anything that would contact someone is shown to you first, and nothing
        is sent until you approve it.
      </p>
      <form
        className="ask-manager-form"
        onSubmit={(e) => {
          e.preventDefault();
          send(text);
        }}
      >
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send(text);
            }
          }}
          rows={2}
          placeholder="e.g. Find dental clinics in Cork, or email Murphy's Pharmacy and ask if they'd like a demo"
          aria-label="Instruction for the Manager"
        />
        <button type="submit" className="btn btn-primary" disabled={!text.trim()}>
          Send
        </button>
      </form>
      <div className="ask-manager-examples">
        <span className="muted">Try:</span>
        {examples.map((example) => (
          <button key={example} type="button" className="ask-manager-chip" onClick={() => send(example)}>
            {example}
          </button>
        ))}
      </div>
    </section>
  );
}
