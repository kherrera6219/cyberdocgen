/**
 * MCP Server
 * Main server for Model Context Protocol
 */

import crypto from 'crypto';
import { Router } from 'express';
import { agentClient } from './agentClient';
import { toolRegistry } from './toolRegistry';
import { AgentAttachment, AgentRequest, ToolContext } from './types';
import { logger } from '../utils/logger';
import { auditService, AuditAction } from '../services/auditService';
import { getUserId } from '../replitAuth';
import { aiLimiter } from '../middleware/security';

export const mcpRouter = Router();

const MAX_BATCH_EXECUTIONS = 10;
const MAX_ATTACHMENTS = 10;
// Per-attachment limit MUST be <= combined attachment limit (API-07)
const MAX_ATTACHMENT_CONTENT_CHARS = 500_000;
const MAX_TOTAL_ATTACHMENT_CONTENT_CHARS = 1_000_000;
const TOOL_EXECUTION_TIMEOUT_MS = 30_000;

/**
 * Sanitize HTTP 500 error responses so internal error details never leak in production (EHR-06).
 */
function formatMcpInternalError(error: unknown): string {
  if (process.env.NODE_ENV === 'production') {
    return 'An internal server error occurred';
  }
  const raw = error instanceof Error ? error.message : 'Unknown error';
  // Strip file paths and stack lines even in non-production
  return raw.split('\n')[0].slice(0, 200);
}

function hashForAudit(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function resolveIdentityContext(req: any): Pick<ToolContext, 'userId' | 'organizationId'> {
  const userId = getUserId(req);
  const organizationId =
    req.organizationId
    || req.user?.organization?.id
    || req.user?.organizationId
    || req.session?.organizationId;

  return {
    userId,
    organizationId,
  };
}

function normalizeAttachments(raw: unknown): { attachments?: AgentAttachment[]; error?: string } {
  if (raw === undefined || raw === null) {
    return {};
  }

  if (!Array.isArray(raw)) {
    return {
      error: 'attachments must be an array when provided',
    };
  }

  if (raw.length > MAX_ATTACHMENTS) {
    return {
      error: `Too many attachments. Maximum allowed is ${MAX_ATTACHMENTS}.`,
    };
  }

  let totalContentLength = 0;
  const normalized: AgentAttachment[] = [];
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        error: `Attachment at index ${index} must be an object`,
      };
    }

    const attachment = item as Record<string, unknown>;
    const name = typeof attachment.name === 'string' ? attachment.name : undefined;
    const type = typeof attachment.type === 'string' ? attachment.type : undefined;
    const content = typeof attachment.content === 'string' ? attachment.content : undefined;

    if (content) {
      if (content.length > MAX_ATTACHMENT_CONTENT_CHARS) {
        return {
          error: `Attachment "${name || 'unnamed-file'}" exceeds maximum size`,
        };
      }
      totalContentLength += content.length;
    }

    normalized.push({ name, type, content });
  }

  if (totalContentLength > MAX_TOTAL_ATTACHMENT_CONTENT_CHARS) {
    return {
      error: `Combined attachment size exceeds maximum allowed (${MAX_TOTAL_ATTACHMENT_CONTENT_CHARS} characters).`,
    };
  }

  return { attachments: normalized.length > 0 ? normalized : undefined };
}

async function executeToolWithTimeout(
  toolName: string,
  parameters: Record<string, any>,
  context: ToolContext,
): Promise<Awaited<ReturnType<typeof toolRegistry.executeTool>>> {
  let timeoutId: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      toolRegistry.executeTool(toolName, parameters, context),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`Tool execution timed out after ${TOOL_EXECUTION_TIMEOUT_MS}ms`));
        }, TOOL_EXECUTION_TIMEOUT_MS);
        timeoutId.unref?.();
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * List all available tools
 * GET /api/mcp/tools
 */
mcpRouter.get('/tools', async (req, res) => {
  try {
    const tools = toolRegistry.getAllToolDocumentation();

    res.json({
      success: true,
      count: tools.length,
      tools
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Failed to list tools', { error: errorMessage });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * Get tool documentation by name
 * GET /api/mcp/tools/:name
 */
mcpRouter.get('/tools/:name', async (req, res) => {
  try {
    const { name } = req.params;
    const tool = toolRegistry.getToolDocumentation(name);

    if (!tool) {
      return res.status(404).json({
        success: false,
        error: 'Tool not found'
      });
    }

    res.json({
      success: true,
      tool
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Failed to get tool', { error: errorMessage });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * Execute a tool directly
 * POST /api/mcp/tools/:name/execute
 */
mcpRouter.post('/tools/:name/execute', aiLimiter, async (req: any, res) => {
  try {
    const { name } = req.params;
    const { parameters, context: additionalContext } = req.body;
    const { userId, organizationId } = resolveIdentityContext(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required',
      });
    }

    if (!toolRegistry.getToolDocumentation(name)) {
      return res.status(404).json({
        success: false,
        error: 'Tool not found',
      });
    }

    if (
      parameters !== undefined
      && (typeof parameters !== 'object' || Array.isArray(parameters) || parameters === null)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid parameters payload',
      });
    }

    const context: ToolContext = {
      userId,
      organizationId,
      sessionId: req.sessionID,
      metadata: additionalContext
    };

    const result = await executeToolWithTimeout(name, parameters || {}, context);

    // Log tool execution metadata without raw parameter values (OBS-08)
    await auditService.logAudit({
      action: AuditAction.READ,
      entityType: 'tool_execution',
      entityId: name,
      userId,
      ipAddress: req.ip,
      metadata: {
        toolName: name,
        organizationId,
        success: result.success,
        parameterKeys: parameters && typeof parameters === 'object' ? Object.keys(parameters) : [],
      }
    });

    res.json({
      success: true,
      result
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Tool execution failed', { error: errorMessage, tool: req.params.name });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * List all registered agents
 * GET /api/mcp/agents
 */
mcpRouter.get('/agents', async (req, res) => {
  try {
    const agents = agentClient.listAgents();

    res.json({
      success: true,
      count: agents.length,
      agents: agents.map(agent => ({
        id: agent.id,
        name: agent.name,
        description: agent.description,
        model: agent.model,
        capabilities: agent.capabilities,
        availableTools: agent.tools
      }))
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Failed to list agents', { error: errorMessage });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * Get agent details
 * GET /api/mcp/agents/:id
 */
mcpRouter.get('/agents/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const agent = agentClient.getAgent(id);

    if (!agent) {
      return res.status(404).json({
        success: false,
        error: 'Agent not found'
      });
    }

    res.json({
      success: true,
      agent: {
        id: agent.id,
        name: agent.name,
        description: agent.description,
        model: agent.model,
        capabilities: agent.capabilities,
        availableTools: agent.tools,
        temperature: agent.temperature,
        maxTokens: agent.maxTokens
      }
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Failed to get agent', { error: errorMessage });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * Execute an agent request
 * POST /api/mcp/agents/:id/execute
 */
mcpRouter.post('/agents/:id/execute', aiLimiter, async (req: any, res) => {
  try {
    const { id } = req.params;
    const { prompt, context: additionalContext, maxIterations, attachments } = req.body;

    if (!agentClient.getAgent(id)) {
      return res.status(404).json({
        success: false,
        error: 'Agent not found',
      });
    }

    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Prompt is required'
      });
    }

    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length > 10000) {
      return res.status(400).json({
        success: false,
        error: 'Prompt exceeds maximum length (10000 characters)',
      });
    }

    const { userId, organizationId } = resolveIdentityContext(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required',
      });
    }

    const normalized = normalizeAttachments(attachments);
    if (normalized.error) {
      return res.status(400).json({
        success: false,
        error: normalized.error,
      });
    }

    const normalizedAttachments = normalized.attachments;
    const iterations = Number.isInteger(maxIterations)
      ? Math.min(Math.max(maxIterations, 1), 10)
      : 5;

    const agentRequest: AgentRequest = {
      agentId: id,
      prompt: trimmedPrompt,
      context: additionalContext,
      maxIterations: iterations,
      attachments: normalizedAttachments,
    };

    const context: ToolContext = {
      userId,
      organizationId,
      sessionId: req.sessionID,
      agentId: id,
      metadata: additionalContext
    };

    const response = await agentClient.execute(agentRequest, context);

    // Log agent execution metadata without raw unsanitized prompts (OBS-08)
    await auditService.logAudit({
      action: AuditAction.CREATE,
      entityType: 'agent_execution',
      entityId: id,
      userId,
      ipAddress: req.ip,
      metadata: {
        agentId: id,
        organizationId,
        promptLength: trimmedPrompt.length,
        promptHash: hashForAudit(trimmedPrompt),
        toolCallsCount: response.toolCalls?.length || 0,
        attachmentCount: normalizedAttachments?.length || 0,
        success: true
      }
    });

    res.json({
      success: true,
      response
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Agent execution failed', { error: errorMessage, agentId: req.params.id });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * Clear agent conversation history
 * POST /api/mcp/agents/:id/clear
 */
mcpRouter.post('/agents/:id/clear', aiLimiter, async (req: any, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required',
      });
    }
    const conversationId = `${userId}_${id}`;

    agentClient.clearConversation(conversationId);

    res.json({
      success: true,
      message: 'Conversation cleared'
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Failed to clear conversation', { error: errorMessage });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * Health check endpoint
 * GET /api/mcp/health
 */
mcpRouter.get('/health', async (req, res) => {
  try {
    const toolCount = toolRegistry.getAllTools().length;
    const agentCount = agentClient.listAgents().length;

    res.json({
      success: true,
      status: 'healthy',
      timestamp: new Date().toISOString(),
      services: {
        toolRegistry: {
          status: 'operational',
          toolsRegistered: toolCount
        },
        agentClient: {
          status: 'operational',
          agentsRegistered: agentCount
        }
      }
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('MCP health check failed', { error: errorMessage });
    res.status(500).json({
      success: false,
      status: 'unhealthy',
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * Batch tool execution — pre-validates ALL items before executing item 1 (API-05)
 * POST /api/mcp/tools/batch
 */
mcpRouter.post('/tools/batch', aiLimiter, async (req: any, res) => {
  try {
    const { executions } = req.body;

    if (!Array.isArray(executions)) {
      return res.status(400).json({
        success: false,
        error: 'executions must be an array'
      });
    }

    if (executions.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'executions cannot be empty',
      });
    }

    if (executions.length > MAX_BATCH_EXECUTIONS) {
      return res.status(400).json({
        success: false,
        error: `Too many executions. Maximum allowed is ${MAX_BATCH_EXECUTIONS}.`,
      });
    }

    const { userId, organizationId } = resolveIdentityContext(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required',
      });
    }

    // Phase 1: Pre-validate EVERY batch item before executing ANY side-effecting tool (API-05)
    const validatedExecutions: Array<{ toolName: string; parameters: Record<string, any> }> = [];
    for (let i = 0; i < executions.length; i++) {
      const execution = executions[i];
      if (!execution || typeof execution !== 'object' || Array.isArray(execution)) {
        return res.status(400).json({
          success: false,
          error: `Execution at index ${i} must be an object`,
        });
      }

      const { toolName, parameters } = execution;
      if (typeof toolName !== 'string' || toolName.trim().length === 0) {
        return res.status(400).json({
          success: false,
          error: `Execution at index ${i} must include a non-empty toolName`,
        });
      }

      if (!toolRegistry.getToolDocumentation(toolName)) {
        return res.status(404).json({
          success: false,
          error: `Tool "${toolName}" not found`,
        });
      }

      if (
        parameters !== undefined
        && (typeof parameters !== 'object' || Array.isArray(parameters) || parameters === null)
      ) {
        return res.status(400).json({
          success: false,
          error: `Invalid parameters for tool "${toolName}"`,
        });
      }

      validatedExecutions.push({
        toolName,
        parameters: parameters ?? {},
      });
    }

    const context: ToolContext = {
      userId,
      organizationId,
      sessionId: req.sessionID
    };

    // Phase 2: Execute validated batch items
    const results: Array<{
      toolName: string;
      result: Awaited<ReturnType<typeof toolRegistry.executeTool>>;
    }> = [];

    for (const { toolName, parameters } of validatedExecutions) {
      const result = await executeToolWithTimeout(toolName, parameters, context);
      results.push({
        toolName,
        result
      });
    }

    res.json({
      success: true,
      results
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Batch tool execution failed', { error: errorMessage });
    res.status(500).json({
      success: false,
      error: formatMcpInternalError(error)
    });
  }
});

/**
 * JSON-RPC 2.0 Model Context Protocol (MCP) compatibility endpoint (API-07)
 * Supports standard MCP methods: initialize, ping, tools/list, tools/call
 * POST /api/mcp/rpc
 */
mcpRouter.post('/rpc', aiLimiter, async (req: any, res) => {
  const body = req.body;
  const id = body && typeof body === 'object' ? (body.id ?? null) : null;

  const sendRpcError = (httpStatus: number, code: number, message: string) => {
    return res.status(httpStatus).json({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
  };

  try {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendRpcError(400, -32600, 'Invalid JSON-RPC request');
    }

    if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return sendRpcError(400, -32600, 'Invalid JSON-RPC 2.0 envelope');
    }

    const method = body.method;
    const params = body.params && typeof body.params === 'object' ? body.params : {};

    switch (method) {
      case 'initialize': {
        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'cyberdocgen-mcp',
              version: '2.4.0',
            },
          },
        });
      }

      case 'notifications/initialized':
      case 'ping': {
        return res.json({
          jsonrpc: '2.0',
          id,
          result: {},
        });
      }

      case 'tools/list': {
        const docs = toolRegistry.getAllToolDocumentation();
        const mcpTools = docs.map((tool: any) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: {
            type: 'object',
            properties: (tool.parameters || []).reduce((acc: Record<string, any>, p: any) => {
              acc[p.name] = {
                type: p.type,
                description: p.description,
                ...(p.enum ? { enum: p.enum } : {}),
              };
              return acc;
            }, {}),
            required: (tool.parameters || []).filter((p: any) => p.required).map((p: any) => p.name),
          },
        }));

        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            tools: mcpTools,
          },
        });
      }

      case 'tools/call': {
        const { userId, organizationId } = resolveIdentityContext(req);
        if (!userId) {
          return sendRpcError(401, -32001, 'Authentication required');
        }

        const toolName = typeof params.name === 'string' ? params.name : '';
        const toolArgs = params.arguments;

        if (!toolName) {
          return sendRpcError(400, -32602, 'Missing required parameter: name');
        }

        if (!toolRegistry.getToolDocumentation(toolName)) {
          return sendRpcError(404, -32602, `Tool "${toolName}" not found`);
        }

        if (
          toolArgs !== undefined
          && (typeof toolArgs !== 'object' || Array.isArray(toolArgs) || toolArgs === null)
        ) {
          return sendRpcError(400, -32602, 'Tool arguments must be an object');
        }

        const context: ToolContext = {
          userId,
          organizationId,
          sessionId: req.sessionID,
        };

        const result = await executeToolWithTimeout(toolName, toolArgs || {}, context);

        await auditService.logAudit({
          action: AuditAction.READ,
          entityType: 'mcp_rpc_tool_call',
          entityId: toolName,
          userId,
          ipAddress: req.ip,
          metadata: {
            toolName,
            organizationId,
            success: result.success,
            argumentKeys: toolArgs && typeof toolArgs === 'object' ? Object.keys(toolArgs) : [],
          },
        });

        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(result.success ? result.data ?? null : { error: result.error }),
              },
            ],
            isError: !result.success,
          },
        });
      }

      default:
        return sendRpcError(404, -32601, `Method not found: ${method}`);
    }
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('MCP JSON-RPC handler failed', { error: errorMessage });
    return sendRpcError(500, -32603, formatMcpInternalError(error));
  }
});

export default mcpRouter;
