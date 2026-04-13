interface Payload {
    operation?: string,
    value?: number,
    imports?: string
}

export default interface ITask {
    type: string,
    taskId: string,
    payload: Payload | null
}