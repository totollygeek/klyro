import { useActions } from "../../action-dialog";

/** "Run runner now" and "Run clerk now": each shows what it would do first, then runs on the owner's word. */
export function Jobs() {
  const { ask, remote } = useActions();
  if (remote) return null;
  return (
    <>
      <button
        type="button"
        className="secondary"
        onClick={() =>
          ask({
            title: "Run the runner now",
            text: "First, what it would claim now. Running it claims those tickets and starts their workers.",
            preview: { kind: "runner", peek: true },
            build: () => ({ kind: "runner", peek: false }),
            runLabel: "Run runner now",
          })
        }
      >
        Run runner
      </button>
      <button
        type="button"
        className="secondary"
        onClick={() =>
          ask({
            title: "Run the clerk now",
            text: "First, what it would do now (a dry run). Running it moves tickets, merges what is ready and writes events.",
            preview: { kind: "clerk", dryRun: true },
            build: () => ({ kind: "clerk", dryRun: false }),
            runLabel: "Run clerk now",
          })
        }
      >
        Run clerk
      </button>
    </>
  );
}
