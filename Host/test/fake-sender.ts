interface Host {
  method(name: string, handler: (params: Record<string, unknown>) => unknown): void;
  send(input: Record<string, unknown>): Promise<{ conversationId: string }>;
}

export default {
  name: 'fake-sender',
  description: '测试用：以别的对话或扩展的身份发消息',
  setup(host: Host) {
    host.method('send', params => host.send({
      requestId: `fake-sender:${Date.now()}:${Math.random()}`,
      conversationId: String(params.conversationId),
      text: String(params.text ?? ''),
      delivery: 'queue',
      ...(typeof params.asAgent === 'string' ? { asAgent: params.asAgent } : {}),
      ...(typeof params.via === 'string' ? { asUser: { kind: 'user', client: 'iPhone', via: params.via } } : {})
    }));
  }
};
