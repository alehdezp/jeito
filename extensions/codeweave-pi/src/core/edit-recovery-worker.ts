import { parentPort, workerData } from "node:worker_threads";
import { recoverEdit, type RecoveryRequest } from "./edit-recovery.ts";

parentPort?.postMessage(recoverEdit(workerData as RecoveryRequest));
