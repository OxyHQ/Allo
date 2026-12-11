export declare function engineCreate(): Promise<number>;
export declare function engineFromState(state: string): Promise<number>;
export declare function engineHandle(handle: number, request: string): Promise<string>;
export declare function engineFree(handle: number): Promise<boolean>;
