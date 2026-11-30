import { z } from 'zod';

export const runtimeAssessmentVersion = 1;

// These describe the delivered application's runtime, independent of the Agent's tools.
const runtimeCapabilities = {
  browser: { description: 'Browser UI, built-in computation, in-session state, and files explicitly selected by the user.', available: true },
  pptx_export: { description: 'The approved PowerPoint download bridge with a fixed file name.', available: true },
  external_service: { description: 'Live data or actions from a remote API, website, model or service.', unavailable: '当前应用预览没有外部服务连接。' },
  persistent_data: { description: 'Application data that survives refresh or needs shared storage.', unavailable: '当前应用预览中的业务数据只在本次页面会话内保留。' },
  user_accounts: { description: 'Accounts, login, access control or multi-user synchronization in the generated app.', unavailable: '当前应用预览没有账号、权限或多人同步服务。' },
  server_execution: { description: 'A server process, background job, or execution outside the browser.', unavailable: '当前应用预览没有服务端任务或代码执行环境。' },
  additional_runtime: { description: 'An interpreter, compiler, native tool or package that the current browser bundle must acquire or run.', unavailable: '当前应用预览没有这项额外的运行环境。' },
  dynamic_pptx_filename: { description: 'A PPTX download file name that changes based on app data or user input.', unavailable: '当前应用预览的 PPTX 导出只使用固定文件名。' },
  other: { description: 'A concrete runtime, device or delivery dependency beyond the listed capabilities.', unavailable: '当前应用预览没有提供这项运行能力。' },
};

export const runtimeRequirementsSchema = z.array(z.strictObject({
  capability: z.enum(Object.keys(runtimeCapabilities)),
  certainty: z.enum(['required', 'uncertain']),
  detail: z.string().trim().min(1).max(120),
  quote: z.string().trim().min(1).max(240),
})).max(12);

export const runtimeScopeInstructions = [
  'For runtimeRequirements, identify dependencies of using the requested application after delivery. Analyze its actual inputs, operations, data and outputs. Classify each nontrivial dependency against these capability IDs:',
  ...Object.entries(runtimeCapabilities).map(([id, { description }]) => `${id}: ${description}`),
  'Use capability other for a concrete unlisted dependency. For each item, quote an exact contiguous phrase from userStatements, not an assistant question. Each detail names the specific capability in the language of the user. Use required when the requested behavior entails it; use uncertain if the user could reasonably mean either a supported implementation or an unavailable one. Include inferences backed by the quoted user need, even if the user did not name the technology.',
  'Record only affirmative needs of the requested result. A technology mentioned in a title, static teaching content, an exclusion, a removed feature, a project lifecycle request or a future optional enhancement is not a dependency. Write [] if there are no nontrivial runtime dependencies. A demand for an implementation or simulated output cannot establish that a runtime is available.',
  'When the requirement clearly needs a real dependency, record it even if a mock, manual entry or simpler editor could be proposed. Treat an explicitly accepted replacement in a later user answer as the revised requirement.',
  'If the user writes in Chinese, write detail in Chinese, keeping proper names such as API or compiler names. Report prerequisites instead of separately classifying ordinary local presentation of their results.',
].join(' ');

export function assessRuntimeRequirements(requirements, statements) {
  const unknownEvidence = requirements.some(({ quote }) => !statements.some((statement) => statement.includes(quote)));
  if (unknownEvidence) return null;
  const missing = requirements.filter(({ capability }) => !runtimeCapabilities[capability].available);
  const required = missing.filter(({ certainty }) => certainty === 'required');
  if (required.length) {
    const missingCapabilities = required.map(({ capability, detail, quote }) => missingRuntimeCapability(capability, detail, quote));
    const reasons = [...new Set(missingCapabilities.map(({ detail, limitation }) => `需要「${detail}」。${limitation}`))];
    return { status: 'unsupported', reason: reasons.join(' '), missingCapabilities };
  }
  if (missing.length) {
    const alternatives = [...new Set(missing.map(({ detail }) => `「${detail}」`))].join('、');
    return { question: `这个应用必须实际使用${alternatives}吗？如果可以只在当前页面处理输入，请说明可接受的做法，我会按确认后的范围生成。` };
  }
  return {};
}

export function missingRuntimeCapability(capability, detail, quote = null, limitation = runtimeCapabilities[capability].unavailable) {
  return { capability, detail, quote, limitation };
}
