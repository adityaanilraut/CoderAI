import type { LlmEndpointDeclaration } from '#/llm/endpoint';

export const openAIEndpoint: LlmEndpointDeclaration = {
  apiKeyEnv: 'OPENAI_API_KEY',
  baseUrlEnv: 'OPENAI_BASE_URL',
};

export const anthropicEndpoint: LlmEndpointDeclaration = {
  apiKeyEnv: 'ANTHROPIC_API_KEY',
  baseUrlEnv: 'ANTHROPIC_BASE_URL',
};

export const geminiEndpoint: LlmEndpointDeclaration = {
  apiKeyEnv: 'GOOGLE_API_KEY',
  baseUrlEnv: 'GOOGLE_GEMINI_BASE_URL',
};

export const vertexEndpoint: LlmEndpointDeclaration = {
  apiKeyEnv: 'VERTEXAI_API_KEY',
  baseUrlEnv: 'GOOGLE_VERTEX_BASE_URL',
};

export const bedrockEndpoint: LlmEndpointDeclaration = {
  apiKeyEnv: 'AWS_BEARER_TOKEN_BEDROCK',
  baseUrlEnv: 'AWS_BEDROCK_BASE_URL',
};
