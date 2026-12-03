declare module 'clarinet' {
  export interface ClarinetParser {
    write(chunk: string): ClarinetParser;
    close(): void;
    onopenobject: ((key?: string) => void) | null;
    onkey: ((key: string) => void) | null;
    onvalue: ((value: unknown) => void) | null;
    onopenarray: (() => void) | null;
    onclosearray: (() => void) | null;
    oncloseobject: (() => void) | null;
    onerror: ((error: Error) => void) | null;
    onend: (() => void) | null;
  }

  export function parser(): ClarinetParser;
}
