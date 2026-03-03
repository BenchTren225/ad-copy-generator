require('dotenv').config();

const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const { google } = require('googleapis');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static('public'));

// ─── Validate required env vars on startup ───────────────────────────────────
if (!process.env.ANTHROPIC_API_KEY) {
  console.error('\n❌ ERROR: ANTHROPIC_API_KEY is missing from your .env file.\n');
  process.exit(1);
}

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Route: Generate ad copy via Claude ──────────────────────────────────────
app.post('/generate', async (req, res) => {
  const { businessName, productService, targetAudience } = req.body;

  if (!businessName || !productService || !targetAudience) {
    return res.status(400).json({ error: 'Please fill in all three fields before generating.' });
  }

  const prompt = `You are an expert Facebook ads copywriter with 10+ years of experience writing high-converting direct response advertising.

Create compelling Facebook ad copy for:
- Business Name: ${businessName}
- Product/Service: ${productService}
- Target Audience: ${targetAudience}

Generate EXACTLY the following, formatted precisely as shown below. Do not add extra commentary before or after.

HEADLINES:
1. [Headline under 40 characters — punchy, benefit-driven]
2. [Headline under 40 characters — punchy, benefit-driven]
3. [Headline under 40 characters — punchy, benefit-driven]
4. [Headline under 40 characters — punchy, benefit-driven]
5. [Headline under 40 characters — punchy, benefit-driven]

BODY COPY:
1. [2-3 sentence ad body. Open with a hook that speaks to a pain point. Follow with the key benefit. Close with a clear call-to-action.]
2. [2-3 sentence ad body. Open with a hook that speaks to a pain point. Follow with the key benefit. Close with a clear call-to-action.]
3. [2-3 sentence ad body. Open with a hook that speaks to a pain point. Follow with the key benefit. Close with a clear call-to-action.]

Rules:
- Headlines must be under 40 characters
- Speak directly to the target audience's desires and frustrations
- Every headline and body copy should feel distinct — no repetition
- Body copy should sound natural and conversational, not corporate`;

  try {
    const message = await anthropic.messages.create({
      model: 'claude-opus-4-6',
      max_tokens: 1500,
      messages: [{ role: 'user', content: prompt }]
    });

    const rawText = message.content[0].text;
    const { headlines, bodyCopy } = parseAdCopy(rawText);

    res.json({ success: true, rawText, headlines, bodyCopy });
  } catch (err) {
    console.error('Claude API Error:', err);

    if (err.status === 401) {
      return res.status(401).json({
        error: 'Invalid Anthropic API key. Double-check the key in your .env file and restart the server.'
      });
    }
    if (err.status === 429) {
      return res.status(429).json({
        error: 'Rate limit hit. Wait a minute and try again, or check your Anthropic plan.'
      });
    }

    res.status(500).json({ error: 'Failed to generate ad copy. Check the terminal for details.' });
  }
});

// ─── Route: Save results to Google Sheets ────────────────────────────────────
app.post('/save-to-sheets', async (req, res) => {
  const { businessName, productService, targetAudience, headlines, bodyCopy } = req.body;

  if (!process.env.GOOGLE_SHEET_ID) {
    return res.status(400).json({
      error: 'GOOGLE_SHEET_ID is missing from your .env file. See setup instructions.'
    });
  }

  // Check credentials file exists before attempting auth
  const fs = require('fs');
  if (!fs.existsSync('credentials.json')) {
    return res.status(400).json({
      error: 'credentials.json file not found in the project folder. See the Google Sheets setup steps.'
    });
  }

  try {
    const auth = new google.auth.GoogleAuth({
      keyFile: 'credentials.json',
      scopes: ['https://www.googleapis.com/auth/spreadsheets']
    });

    const sheets = google.sheets({ version: 'v4', auth });
    const spreadsheetId = process.env.GOOGLE_SHEET_ID;

    // Check whether headers already exist in row 1
    const check = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'Sheet1!A1'
    });

    const hasHeaders =
      check.data.values &&
      check.data.values.length > 0 &&
      check.data.values[0][0] === 'Date';

    if (!hasHeaders) {
      // Write header row on first use
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: 'Sheet1!A1',
        valueInputOption: 'RAW',
        requestBody: {
          values: [[
            'Date',
            'Business Name',
            'Product / Service',
            'Target Audience',
            'Headline 1', 'Headline 2', 'Headline 3', 'Headline 4', 'Headline 5',
            'Body Copy 1', 'Body Copy 2', 'Body Copy 3'
          ]]
        }
      });
    }

    // Pad arrays in case Claude returned fewer items than expected
    const h = [...(headlines || [])];
    const b = [...(bodyCopy || [])];
    while (h.length < 5) h.push('');
    while (b.length < 3) b.push('');

    const row = [
      new Date().toLocaleString(),
      businessName,
      productService,
      targetAudience,
      h[0], h[1], h[2], h[3], h[4],
      b[0], b[1], b[2]
    ];

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: 'Sheet1!A:L',
      valueInputOption: 'RAW',
      requestBody: { values: [row] }
    });

    res.json({ success: true, message: 'Saved to Google Sheets!' });
  } catch (err) {
    console.error('Google Sheets Error:', err);

    if (err.code === 403) {
      return res.status(403).json({
        error: 'Permission denied. Make sure you shared the Google Sheet with your service account email address (ends in @...iam.gserviceaccount.com).'
      });
    }
    if (err.code === 404) {
      return res.status(404).json({
        error: 'Google Sheet not found. Double-check the GOOGLE_SHEET_ID in your .env file.'
      });
    }

    res.status(500).json({ error: 'Failed to save: ' + err.message });
  }
});

// ─── Parse Claude's structured response ──────────────────────────────────────
function parseAdCopy(text) {
  const headlines = [];
  const bodyCopy = [];

  // Extract everything between HEADLINES: and BODY COPY:
  const headlinesMatch = text.match(/HEADLINES:\s*\n([\s\S]*?)(?=\nBODY COPY:)/i);
  if (headlinesMatch) {
    const lines = headlinesMatch[1].split('\n');
    for (const line of lines) {
      const m = line.match(/^\s*\d+[.):\-]\s*(.+)/);
      if (m) {
        // Strip any surrounding brackets Claude might add
        headlines.push(m[1].trim().replace(/^\[|\]$/g, ''));
      }
    }
  }

  // Extract everything after BODY COPY:
  const bodyMatch = text.match(/BODY COPY:\s*\n([\s\S]*?)$/i);
  if (bodyMatch) {
    const bodyText = bodyMatch[1];
    // Split on lines that start a new numbered item
    const parts = bodyText.split(/\n(?=\d+[.):\-]\s)/);
    for (const part of parts) {
      const stripped = part.replace(/^\d+[.):\-]\s*/, '').trim().replace(/^\[|\]$/g, '');
      if (stripped) {
        // Collapse any internal newlines into spaces
        bodyCopy.push(stripped.replace(/\n/g, ' ').replace(/\s{2,}/g, ' '));
      }
    }
  }

  return { headlines, bodyCopy };
}

// ─── Start server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('\n✅ Ad Copy Generator is running!');
  console.log(`   Open your browser and go to: http://localhost:${PORT}\n`);
});
