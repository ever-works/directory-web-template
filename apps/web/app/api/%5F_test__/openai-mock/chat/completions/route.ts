// App Router treats a leading underscore as a private folder. Escape its first
// character so the documented /api/__test__/... fixture can actually be reached.
// The handler still returns 404 outside explicitly enabled, non-production runs.
export { POST } from '@/app/api/__test__/openai-mock/chat/completions/route';
