import { deserializeError } from "serialize-error";
import SlotMap from "../slot_map.js";
import type {
  Task,
  TaskHandle,
  WorkerResponse,
  WorkerRequest,
  TaskArgs,
  WorkerReturnResponse,
  WorkerSuspendResponse,
} from "./types.js";
import { BorrowGuard, markBorrowed } from "./borrow_guard.js";

export const taskHandle = <T extends Task>(
  id: T["taskId"],
  transfer?: (...args: Parameters<T>) => Transferable[]
): TaskHandle<Parameters<T>, Awaited<ReturnType<T>>["result"]> => ({ id, transfer });

type StoredPromise = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  borrows: BorrowGuard[];
};

type WaitingTask<In extends unknown[], Out> = {
  promiseId: number;
  taskHandle: TaskHandle<In, Out>;
  args: In;
};

const isReturnResponse = <T extends Task>(
  response: WorkerResponse<T>
): response is WorkerSuspendResponse & WorkerReturnResponse<T> => {
  return (response as WorkerReturnResponse<T>).id !== undefined;
};

export class TaskPool {
  private workerCount = 0;
  private idleWorkers: { worker: Worker; runningTasks: number }[] = [];
  private promises: SlotMap<StoredPromise> = new SlotMap();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private queue: WaitingTask<any[], any>[] = [];

  constructor(
    private readonly workerPath: URL,
    public maxWorkers = navigator.hardwareConcurrency ?? 4
  ) {}

  private handleWorkerReturn(message: WorkerReturnResponse) {
    const promise = this.promises.remove(message.id);
    if (promise === undefined) {
      console.error(
        `TaskPool: received worker response for nonexistent task ID ${message.id} with type "${message.task}"`
      );
      return;
    }

    const borrowsExpected = promise.borrows.length;
    const borrowsReceived = message.borrows.length;
    if (borrowsExpected === borrowsReceived) {
      for (let i = 0; i < borrowsReceived; i++) {
        promise.borrows[i].restore(message.borrows[i]);
      }
    } else {
      console.error(
        `TaskPool: number of borrows returned from task "${message.task}" with ID ${message.id} did not match (expected ${borrowsExpected}, received ${borrowsReceived})`
      );
    }

    if (message.error) {
      promise.reject(deserializeError(message.result));
    } else {
      promise.resolve(message.result);
    }

    this.submitTasks();
    promise.borrows.forEach((borrow) => borrow.afterRestore());
  }

  private addWorker() {
    const worker = new Worker(this.workerPath, { type: "module" });
    let ready = false;
    worker.onmessage = (message) => {
      const response = message.data as WorkerResponse;

      const { runningTasks } = response;
      if (runningTasks === 0) {
        this.idleWorkers.push({ worker, runningTasks });
      } else {
        this.idleWorkers.unshift({ worker, runningTasks });
      }

      if (!ready) {
        ready = true;
        this.submitTasks();
      } else if (isReturnResponse(response)) {
        this.handleWorkerReturn(response);
      } else {
        this.submitTasks();
      }
    };
    this.workerCount += 1;
  }

  private getWorker(): Worker | undefined {
    // TODO this ought to fill up available worker capactiy rather than putting several suspended tasks on one worker
    if (this.idleWorkers.length === 0) {
      // We're out of workers! We should probably have more of them
      if (this.workerCount < this.maxWorkers) {
        this.addWorker();
      }
      return undefined;
    }

    if (this.idleWorkers[this.idleWorkers.length - 1].runningTasks === 0) {
      const { worker } = this.idleWorkers.pop()!;
      return worker;
    }

    let workerEntry = this.idleWorkers[0];
    let workerIndex = 0;
    for (let i = 1; i < this.idleWorkers.length; i++) {
      if (this.idleWorkers[i].runningTasks < workerEntry.runningTasks) {
        workerEntry = this.idleWorkers[i];
        workerIndex = i;
      }
    }

    this.idleWorkers.splice(workerIndex, 1);
    return workerEntry.worker;
  }

  private submitTasks() {
    let i = 0;
    iterTasks: while (i < this.queue.length) {
      const task = this.queue[i];
      const borrowedBuffers: ArrayBuffer[] = [];
      const args: unknown[] = [];
      // Handle borrowed buffers
      for (const arg of task.args) {
        if (BorrowGuard.isBorrowGuard(arg)) {
          const array = arg.get();
          // Task is not ready -- some resource it depends on is in use by another task
          if (array === undefined) {
            i++;
            continue iterTasks;
          }
          args.push(markBorrowed(array));
          borrowedBuffers.push(array.buffer);
        } else {
          args.push(arg);
        }
      }

      const worker = this.getWorker();
      if (worker === undefined) {
        // We have a ready task but we're out of workers to run it on
        return;
      }

      this.queue.splice(i, 1);
      const transfer = [...borrowedBuffers, ...(task.taskHandle.transfer?.(...task.args) ?? [])];
      worker.postMessage(
        {
          task: task.taskHandle.id,
          id: task.promiseId,
          args,
        } as WorkerRequest,
        { transfer }
      );
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public runTask<In extends any[], Out>(taskHandle: TaskHandle<In, Out>, ...args: TaskArgs<In>): Promise<Out> {
    const borrows = args.filter(BorrowGuard.isBorrowGuard);
    const promise = new Promise((resolve, reject) => {
      const promiseId = this.promises.insert({ resolve, reject, borrows });
      this.queue.push({ taskHandle, promiseId, args });
    });
    this.submitTasks();
    return promise as Promise<Out>;
  }
}
