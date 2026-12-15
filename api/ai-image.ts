// POST /api/ai-image — server-only AI ad-image generation (AI Ad Creative Studio).
// Uses the OpenAI Images API with the server-side key.
// Model fallback: the primary model is IMAGE_MODEL || 'gpt-image-1'. Some
// OpenAI keys cannot use gpt-image-1 yet (the provider answers "The model
// 'gpt-image-1' does not exist" until the organization is verified), so when
// the provider rejects the primary model as unknown, the endpoint retries
// automatically with DALL-E 3 for plain generations and DALL-E 2 for photo
// edits — both work on ordinary paid OpenAI keys. The response always says
// which model actually made each image, so the UI never claims otherwise.
// Rules: (1) caller must send a verified Supabase JWT; (2) business_id is
// resolved server-side from that user — never trusted from the body;
// (3) plan AI-generation limits are checked and counted (1 count per image);
// (4) image key is server-only — IMAGE_API_KEY, falling back to AI_API_KEY.
// If missing, return 503 — NEVER return a fake or stock image as generated;
// (5) this endpoint NEVER publishes anything. It only returns generated images.
// Sizes: the ad formats the app offers (1080x1080, 1080x1350, 1080x1920,
// 1200x628) are mapped to the closest size the model supports
// (gpt-image-1: 1024x1024, 1024x1536, 1536x1024; DALL-E 3: 1024x1024,
// 1024x1792, 1792x1024; DALL-E 2 edits: 1024x1024). The response always states
// the actual size generated, so the UI never claims a size it did not produce.
// Uploads: an uploaded product photo is sent to the Images Edits API so the
// real product appears in the ad. A brand logo is NOT sent to the model
// (image models cannot reproduce a logo faithfully) — the app overlays the
// logo in the browser when downloading instead.
import { verifySupabaseUser, readJsonBody, rateLimit, validateString } from './_lib/auth.js'
import { getServiceClient, getBusinessForUser } from './_lib/supabase-server.js'
export const config = { runtime: 'nodejs' }

const PLATFORMS: Record<string, string> = {
  facebook: 'Facebook feed ad',
  instagram: 'Instagram feed ad, visually striking',
  google: 'Google Display ad, clear headline space, readable even at small sizes',
  linkedin: 'LinkedIn ad, professional B2B tone',
  tiktok: 'TikTok ad, vertical, bold, energetic, made for a young audience',
  pinterest: 'Pinterest ad, inspirational, beautiful imagery',
  youtube: 'YouTube ad, bold thumbnail style, high contrast',
}
const STYLES: Record<string, string> = {
  professional: 'clean professional business advertisement, trustworthy, sharp corporate look',
  realistic: 'realistic product photography, studio lighting, photorealistic, high detail',
  luxury: 'luxury advertising, premium, elegant, high-end feel',
  modern: 'modern promotional ad, bold colors, dynamic layout, contemporary design',
  minimalist: 'minimalist advertising, lots of white space, simple, one clear focal point',
  lifestyle: 'lifestyle advertising, real people using the product in everyday life, warm and relatable',
  before_after: 'before and after comparison ad, split view showing the transformation, dramatic visible difference',
  ecommerce: 'e-commerce product ad, product centered on a clean background, space for a price and shop button',
  local: 'local business ad, friendly neighbourhood feel, community trust, clear space for phone and location',
  seasonal: 'seasonal promotional ad, festive, timely seasonal mood',
}
const SIZES: Record<string, { api: string; label: string }> = {
  square: { api: '1024x1024', label: 'Square 1080 × 1080' },
  portrait: { api: '1024x1536', label: 'Portrait 1080 × 1350' },
  story: { api: '1024x1536', label: 'Story / Reels 1080 × 1920' },
  landscape: { api: '1536x1024', label: 'Landscape 1200 × 628' },
}
const DALLE3_SIZES: Record<string, string> = {
  square: '1024x1024',
  portrait: '1024x1792',
  story: '1024x1792',
  landscape: '1792x1024',
}

function buildPrompt(b: any, platform: string, style: string, sizeLabel: string): string {
  const parts = [
    `Create a ${sizeLabel} advertisement image for ${PLATFORMS[platform] || PLATFORMS.facebook}.`,
    `Business: ${b.businessName} (${b.industry}).`,
    `Product or service: ${b.product}.`,
    `Target audience: ${b.audience} in ${b.country}.`,
    `Style: ${STYLES[style] || STYLES.professional}.`,
  ]
  if (b.brandColor1 || b.brandColor2) parts.push(`Brand colors: ${[b.brandColor1, b.brandColor2].filter(Boolean).join(' and ')} — use them in the design.`)
  if (b.background) parts.push(`Background: ${b.background}.`)
  if (b.customPrompt) parts.push(`Extra direction: ${b.customPrompt}`)
  parts.push(`Include the business name "${b.businessName}" as clear, readable text in the design. Leave clean space for a headline and a call to action.`)
  parts.push('Do not invent prices, guarantees, testimonials, or fake reviews. Photorealistic, high quality, advertising-grade.')
  return parts.join(' ')
}

function b64ToBlob(b64: string): { blob: Blob | null; filename: string } {
  try {
    const m = String(b64).match(/^data:(image\/\w+);base64,/)
    // A data URL states its own type; raw base64 (a previously generated
    // image) is PNG. DALL-E 2 edits require PNG, so the app uploads PNG.
    const mime = m ? m[1] : 'image/png'
    const clean = String(b64).replace(/^data:image\/\w+;base64,/, '')
    if (!clean || clean.length > 6_000_000) return { blob: null, filename: 'product.png' }
    return { blob: new Blob([Buffer.from(clean, 'base64')], { type: mime }), filename: mime === 'image/png' ? 'product.png' : 'product.jpg' }
  } catch { return { blob: null, filename: 'product.png' } }
}

async function extractB64(item: any): Promise<{ b64: string; revisedPrompt?: string }> {
  if (item?.b64_json) return { b64: item.b64_json, revisedPrompt: item.revised_prompt }
  if (item?.url) {
    const r = await fetch(item.url)
    if (!r.ok) throw new Error('AI provider returned an image URL that could not be downloaded.')
    const buf = Buffer.from(await r.arrayBuffer())
    return { b64: buf.toString('base64'), revisedPrompt: item.revised_prompt }
  }
  throw new Error('AI provider returned no image.')
}

function modelNotFound(message: string): boolean {
  return /does not exist/i.test(message) || /model .* not (found|available)/i.test(message) || /(unknown|invalid) model/i.test(message)
}

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed. Use POST.' })
  const user = await verifySupabaseUser(req)
  if (!user) return res.status(401).json({ error: 'Not signed in.' })
  if (!rateLimit(`ai-image:${user.id}`, 10, 60_000)) return res.status(429).json({ error: 'Too many image requests. Please wait a minute and try again.' })
  const business = await getBusinessForUser(user.id)
  if (!business) return res.status(400).json({ error: 'Finish business onboarding first — no business profile was found for this account.' })
  const body = readJsonBody(req)
  const apiKey = process.env.IMAGE_API_KEY || process.env.AI_API_KEY
  if (!apiKey) return res.status(503).json({ error: 'AI image generation is not configured yet: IMAGE_API_KEY (or AI_API_KEY) is missing on the server. Add it in Vercel Environment Variables (never in frontend code or GitHub), then redeploy. No image was generated.' })
  const imageBase = (process.env.IMAGE_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')
  const model = process.env.IMAGE_MODEL || 'gpt-image-2.6-flare'
  const platform = PLATFORMS[body.platform] ? String(body.platform) : 'facebook'
  const style = STYLES[body.style] ? String(body.style) : 'professional'
  const sizeKey = SIZES[body.size] ? String(body.size) : 'square'
  const size = SIZES[sizeKey]
  const variations = [1, 2, 4].includes(Number(body.variations)) ? Number(body.variations) : 1
  const fields = {
    businessName: validateString(body.businessName || business.business_name, 120) || business.business_name,
    industry: validateString(body.industry || business.industry, 80) || business.industry,
    product: validateString(body.product, 200) || 'our services',
    audience: validateString(body.audience, 200) || 'local homeowners',
    country: validateString(body.country, 80) || 'United States',
    brandColor1: validateString(body.brandColor1, 20),
    brandColor2: validateString(body.brandColor2, 20),
    background: validateString(body.background, 200),
    customPrompt: validateString(body.customPrompt, 1000),
  }
  const promptOverride = validateString(body.promptOverride, 2000)
  const prompt = promptOverride || buildPrompt(fields, platform, style, size.label)
  const productImageB64 = typeof body.productImageB64 === 'string' ? body.productImageB64 : ''
  const baseImageB64 = typeof body.baseImageB64 === 'string' ? body.baseImageB64 : ''
  // Plan limit check (monthly count, best-effort). Each image counts as 1.
  try {
    const sb = getServiceClient()
    const month = new Date().toISOString().slice(0, 7)
    const { data: sub } = await sb.from('subscriptions').select('plan_id').eq('business_id', business.id).eq('status', 'active').maybeSingle()
    const { data: plan } = sub ? await sb.from('plans').select('ai_generation_limit').eq('id', (sub as any).plan_id).maybeSingle() : { data: null }
    const limit = (plan as any)?.ai_generation_limit as number | null
    if (limit != null) {
      const since = `${month}-01T00:00:00.000Z`
      const { count } = await sb.from('ai_generations').select('id', { count: 'exact', head: true }).eq('business_id', business.id).gte('created_at', since)
      if ((count || 0) + variations > limit) return res.status(402).json({ error: `Your plan's AI limit (${limit} generations/month) does not cover ${variations} image(s) — ${limit - (count || 0)} left this month. Generate fewer variations or upgrade your plan.` })
    }
  } catch { /* limit check failure must not block generation silently — continue */ }

  async function callGenerations(m: string, sizeApi: string): Promise<{ b64: string; revisedPrompt?: string }> {
    // Never send response_format: gpt-image models reject it, and DALL-E 3
    // rejects it now too ("Unknown parameter: 'response_format'"). Without
    // it, gpt-image returns base64 and DALL-E returns a URL — extractB64
    // handles both.
    const payload: Record<string, unknown> = { model: m, prompt, size: sizeApi, n: 1 }
    const r = await fetch(`${imageBase}/images/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!r.ok) { const t = await r.text(); throw new Error(`AI provider returned an error (${r.status}). ${t.slice(0, 300)}`) }
    const j: any = await r.json()
    return extractB64(j?.data?.[0])
  }

  async function callEdits(m: string, sizeApi: string, inputB64: string, editPrompt: string): Promise<{ b64: string; revisedPrompt?: string }> {
    const { blob, filename } = b64ToBlob(inputB64)
    if (!blob) throw new Error('The uploaded image could not be read. Try a smaller JPG or PNG (under 4 MB).')
    const form = new FormData()
    form.append('image', blob, filename)
    form.append('prompt', editPrompt)
    form.append('model', m)
    form.append('size', sizeApi)
    form.append('n', '1')
    const r = await fetch(`${imageBase}/images/edits`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form })
    if (!r.ok) { const t = await r.text(); throw new Error(`AI provider returned an error (${r.status}). ${t.slice(0, 300)}`) }
    const j: any = await r.json()
    return extractB64(j?.data?.[0])
  }

  async function generateOnce(): Promise<{ b64: string; revisedPrompt?: string; modelUsed: string; actualSize: string; fallbackNote?: string }> {
    const inputImage = baseImageB64 || productImageB64
    const editPrompt = baseImageB64
      ? (promptOverride || `Keep the product, people and layout of this ad exactly the same. Only change the background to: ${fields.background || 'a clean, bright, professional setting'}. Do not change any text. Photorealistic, advertising-grade.`)
      : `Use the uploaded product photo as the hero product in this advertisement. Keep the product exactly as shown — same shape, color and details. ${prompt}`
    try {
      if (inputImage) {
        const r = await callEdits(model, size.api, inputImage, editPrompt)
        return { ...r, modelUsed: model, actualSize: size.api }
      }
      const r = await callGenerations(model, size.api)
      return { ...r, modelUsed: model, actualSize: size.api }
    } catch (e: any) {
      const msg = e?.message || ''
      if (!modelNotFound(msg)) throw e
      // Primary model is not available on this key (retired by OpenAI or not
      // enabled) — try the other current GPT Image models in order. DALL-E
      // and gpt-image-1.x were shut down in 2026, so they are not fallbacks.
      const fallbacks = ['gpt-image-2.5-flare', 'gpt-image-2'].filter(m => m !== model)
      let lastError: any = e
      for (const fb of fallbacks) {
        try {
          const r = inputImage ? await callEdits(fb, size.api, inputImage, editPrompt) : await callGenerations(fb, size.api)
          return { ...r, modelUsed: fb, actualSize: size.api, fallbackNote: `The model ${model} is not available on your OpenAI key, so this image was made with ${fb} instead.` }
        } catch (e2: any) {
          lastError = e2
          if (!modelNotFound(e2?.message || '')) throw e2
        }
      }
      throw lastError
    }
  }

  try {
    const results = await Promise.all(Array.from({ length: variations }, () => generateOnce()))
    try {
      const sb = getServiceClient()
      for (let i = 0; i < results.length; i++) {
        await sb.from('ai_generations').insert({ business_id: business.id, user_id: user.id, kind: 'image', prompt_excerpt: prompt.slice(0, 200) })
      }
    } catch { /* counting failure is non-fatal */ }
    const fallbackNote = results.find(r => r.fallbackNote)?.fallbackNote || ''
    const first = results[0]
    return res.status(200).json({
      model: first.modelUsed,
      requestedSize: size.label,
      actualSize: first.actualSize,
      prompt,
      images: results.map((r) => ({ b64: r.b64, format: 'png', sizeLabel: size.label, actualSize: r.actualSize, modelUsed: r.modelUsed, prompt, revisedPrompt: r.revisedPrompt || null })),
      note: `Generated at ${first.actualSize} (closest supported size to ${size.label}).${fallbackNote ? ` ${fallbackNote}` : ''}`,
    })
  } catch (e: any) {
    const em = e?.message || 'unknown error'
    if (/verif/i.test(em)) return res.status(502).json({ error: 'OpenAI needs your organization verified before it will generate images. Go to platform.openai.com → Settings → Organization → Verify, complete the ID check, then try again. No image was generated.' })
    return res.status(502).json({ error: `Image generation failed: ${em}` })
  }
}
