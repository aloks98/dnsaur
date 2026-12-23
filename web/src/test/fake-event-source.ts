export class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly url: string;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  emitOpen(): void {
    if (this.closed) return;
    this.onopen?.();
  }

  emit(data: unknown): void {
    if (this.closed) return;
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent<string>);
  }

  emitRaw(data: string): void {
    if (this.closed) return;
    this.onmessage?.({ data } as MessageEvent<string>);
  }

  emitError(): void {
    if (this.closed) return;
    this.onerror?.();
  }

  close(): void {
    this.closed = true;
  }
}
