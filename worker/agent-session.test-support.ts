/** A Durable Object's storage in memory, for the Agent session tests. */
export class MemoryStorage {
  readonly values = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value));
  }
  async list({ limit }: { limit: number }): Promise<Map<string, unknown>> {
    return new Map([...this.values].slice(0, limit));
  }
  async delete(keys: string[]): Promise<number> {
    return keys.filter((key) => this.values.delete(key)).length;
  }
  async deleteAll(): Promise<void> {
    this.values.clear();
  }
  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarm = scheduledTime;
  }
}
