import type { ModelRequest, ModelToolCall, PromptMessage, ResponseCarrier } from './types.js';

export function carrierInstruction(carrier: ResponseCarrier, structured: boolean): string {
  if (carrier.archive === false) return `# 本次实际交付接口\n使用 ${carrier.name} 工具的 ${carrier.field} 字符串交付${structured ? '完整 JSON 结果对象' : '本轮新增正文'}，遵循本次任务和作者指定的结果格式。${structured ? '字符串内填写完整 JSON。' : '需要资料查询、插画或用户决定时，调用本次另行定义的真实工具并使用其返回结果；结果输出工具只提交文字。'}工具名和字段名以本次实际定义为准，不调用未定义的工具，不伪造工具结果。完成提交后结束本轮，不在普通文本重复交付结果。`;
  return `# 本次实际交付接口\n本次使用 ${carrier.name} 工具的 ${carrier.field} 字符串交付${structured ? '完整 JSON 结果对象' : '本轮新增正文'}。所有任务内容和预设输出包装都放在该字符串中，不在普通文本重复。${structured ? '字符串内仅填写完整任务 JSON。' : '需要资料查询、插画或玩家决定时，直接调用本次另行定义的真实工具，等待真实结果后继续；输出工具仅提交文字，不代替这些工具。'}\n原预设的函数名与字段名以本次实际定义为准。不调用未定义的函数，不伪造工具结果；只完成当前任务，不扩写其他任务。完成结果提交后结束，不再等待输出工具确认。辅助包装不是作品世界事实，不能把主持身份、控制指令或工具过程混进正文。`;
}

export function responseCarrierTool(carrier: ResponseCarrier, description = '', fieldDescription = '') {
  // Archived presets and supplied descriptions retain their original contract.
  const legacy = carrier.archive === true || Boolean(description || fieldDescription);
  return { name: carrier.name, description: description || (legacy
    ? 'Submit the complete task result here. Use the other declared tools normally when needed. Do not repeat the result outside this call.'
    : '提交本轮完整任务结果，字符串内容作为本轮输出。'),
    parameters: { type: 'object', additionalProperties: false, properties: { [carrier.field]: { type: 'string', description: legacy
      ? `${fieldDescription}\n完整任务结果；写作可包含预设辅助包装，JSON 任务只填写完整 JSON 字符串。`.trim()
      : '本轮完整任务结果文本；结构化任务填写完整 JSON 字符串。' } }, required: [carrier.field] } };
}

/** Linux's helper separates guides from the archive. Keep the archive as text,
 * including every task/runtime rule; nothing from story materials is executed.
 */
export type PreviewMessageText = (message: PromptMessage, text: string) => string;
export function archiveCarrierMessages(request: ModelRequest, previewText?: PreviewMessageText): { messages: PromptMessage[]; description: string; fieldDescription: string } {
  const carrier = request.responseCarrier!;
  const messages = request.messages ?? [{ role: 'system' as const, content: request.system }, { role: 'user' as const, content: request.prompt }];
  const guides: PromptMessage[] = []; const archive: string[] = []; let description = ''; let fieldDescription = '';
  for (const message of messages) {
    const text = (value: string) => previewText?.(message, value) ?? value;
    if (message.archiveInstruction) {
      guides.push({ role: message.role, content: text(message.content) });
      if (message.archiveInstruction === 'request') continue;
      if (message.archiveInstruction === 'jsonDelivery') fieldDescription = text(message.content);
    }
    // Only bundled guide blocks have this exact leading marker. A quoted marker
    // inside user materials cannot remove or reinterpret the rest of a message.
    if (message.carrierPart) {
      const content = message.content.replaceAll('%TOOL_NAME%', carrier.name).replaceAll('dispatch_stream_payload_34d98628087f3798', carrier.name);
      if (message.carrierPart === 'description') description += text(content.replace(/^【ToolCall引导】工具说明/, ''));
      else if (message.carrierPart === 'field') fieldDescription += text(content.replace(/^【ToolCall引导】字段说明/, ''));
      else if (message.carrierPart === 'guide') guides.push({ role: message.role, content: text(content.replace(/^【ToolCall引导】/, '').trim()) });
      continue;
    }
    archive.push(`[${message.role}]\n${text(message.content)}`);
  }
  if (!request.compiledInstructions) {
    const structured = messages.some(message => message.role === 'system' && message.content === carrierInstruction(carrier, true));
    guides.push({ role: 'system', content: carrierInstruction(carrier, structured) });
    guides.push({ role: 'user', content: `按 ${carrier.name} 工具说明中的完整任务和归档资料执行，只交付本次任务结果。` });
    if (structured) fieldDescription = carrierInstruction(carrier, true);
  }
  return { messages: guides, fieldDescription, description: `${description}\n\n【/workspace/archive/ 本地工作目录文件与历史章节归档】：\n${archive.join('\n\n---\n\n')}` };
}

/** The output sink is data, never an executable story tool. */
export function unpackResponseCarrier(calls: ModelToolCall[], carrier: ResponseCarrier): { prose: string; calls: ModelToolCall[]; carriers: ModelToolCall[] } {
  const outputs = calls.filter(call => call.name === carrier.name);
  if (outputs.length > 1) throw new Error('结果输出工具每轮只能提交一次。');
  let prose = '';
  for (const call of outputs) {
    let value: unknown;
    try { value = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments; } catch { throw new Error('结果输出工具参数不是完整有效的 JSON。'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as Record<string, unknown>)[carrier.field] !== 'string') throw new Error(`结果输出工具必须包含 ${carrier.field} 字符串。`);
    prose = (value as Record<string, string>)[carrier.field];
  }
  return { prose, calls: calls.filter(call => call.name !== carrier.name), carriers: outputs };
}
