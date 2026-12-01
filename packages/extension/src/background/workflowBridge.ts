// Local bridge requests for completed, tab-attributed Chrome downloads.
import { TabAgentError, WorkflowHashedSchema } from "@tabagent/protocol";

let send: (message: unknown) => boolean = () => false;
const pending = new Map<string, (sha256?: string) => void>();

export function setWorkflowSender(sender: typeof send) {
  send = sender;
}

export function hashWorkflowDownload(filename: string, bytes: number | undefined, timeout: number): Promise<string> {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (sha256?: string) => {
      pending.delete(id);
      clearTimeout(timer);
      if (sha256) resolve(sha256);
      else reject(new TabAgentError("BAD_REQUEST", "The local bridge could not hash the workflow artifact"));
    };
    const timer = setTimeout(finish, timeout);
    pending.set(id, finish);
    if (!send({ type: "workflow.hash", id, filename, bytes })) {
      pending.delete(id);
      clearTimeout(timer);
      reject(new TabAgentError("NO_EXTENSION", "The paired workflow bridge is offline"));
    }
  });
}

export function onWorkflowHashed(message: unknown) {
  const result = WorkflowHashedSchema.safeParse(message);
  if (result.success) pending.get(result.data.id)?.(result.data.sha256);
}
