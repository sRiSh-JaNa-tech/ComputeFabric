export interface TaskPayload {
    imports?: string;
    code?: string;
    codeId?: string;
    vars?: Record<string, unknown>;
    fn_b64?: string;
    args_b64?: string;
    kwargs_b64?: string;
    items_b64?: string;
    mode?: 'cell' | 'callable' | 'map_chunk';
}

export default interface ITask {
    type: string;
    taskId: string;
    payload: TaskPayload | null;
}
