import { describe, expect, it } from 'vitest';
import {
  containsAnyDigit,
  containsLink,
  containsMention,
  containsPhoneNumber,
  MAX_REPLY_LENGTH,
  validateReplyText,
} from '../src/shared/reply-validator.js';

describe('containsPhoneNumber', () => {
  it.each([
    '9876543210',
    'DM me at +91 98765 43210',
    'Call (555) 123-4567 today',
    'Reach us: 555.123.4567',
    'Number is 555 123 4567',
    '98765-43210',
    '98765 / 43210',
    '98765_43210',
    '98765\u201343210',
    '98765\u201443210',
    '9 8 7 6 5 4 3 2 1 0',
    '+1-800-555-0199',
    '９８７６５４３２１０',
    '98765\u200B43210',
    '९८७६५४३२१०',
  ])('detects phone number in: %s', (text) => {
    expect(containsPhoneNumber(text)).toBe(true);
  });

  it.each([
    'Sent you a DM!',
    'We reply 24/7, just send a message.',
    '987654321',
    'Order 12345 ships in 2-3 days.',
    'Valid until 12/31/2026!',
    'Options are 999 or 1499 or 2499.',
    'Call 12345 6789',
  ])('does not flag non-phone text: %s', (text) => {
    expect(containsPhoneNumber(text)).toBe(false);
  });
});

describe('containsLink', () => {
  it.each([
    'https://example.com',
    'http://example.com/deal',
    'Check HTTP://EXAMPLE.COM',
    'ftp://files.example.org',
    'Visit www.example.com',
    'Go to example.com for details',
    'Link: bit.ly/abc123',
    'See linktr.ee/mybrand',
    'Message wa.me',
    'Message wa.me/12345',
    'Visit myshop.in/deal',
    'Watch youtu.be/xyz',
    'Join t.me/mychannel',
    'Open (example.com).',
  ])('detects link in: %s', (text) => {
    expect(containsLink(text)).toBe(true);
  });

  it.each([
    'Please DM us for the details!',
    'Check your inbox, sent the info there.',
    'We are open 9 a.m. to 6 p.m. daily.',
    'Thanks! Message us e.g. with your size.',
    'Thanks.To get details, send a DM.',
    'Sure.In your DM soon.',
    'Price is Rs.100 only.',
  ])('does not flag non-link text: %s', (text) => {
    expect(containsLink(text)).toBe(false);
  });
});

describe('validateReplyText', () => {
  it('accepts valid DM reply text and trims outer whitespace', () => {
    expect(validateReplyText('  Please DM us for the details!  ')).toEqual({
      valid: true,
      text: 'Please DM us for the details!',
    });
  });

  it('rejects empty or whitespace-only text', () => {
    expect(validateReplyText('   \n\t  ')).toEqual({
      valid: false,
      issues: [{ code: 'empty', message: 'Reply text cannot be empty.' }],
    });
  });

  it('enforces length strictly under 2200 characters', () => {
    expect(validateReplyText('a'.repeat(MAX_REPLY_LENGTH - 1)).valid).toBe(true);

    const tooLong = validateReplyText('a'.repeat(MAX_REPLY_LENGTH));
    expect(tooLong.valid).toBe(false);
    if (!tooLong.valid) {
      expect(tooLong.issues.map((issue) => issue.code)).toEqual(['too_long']);
    }
  });

  it('reports all violations together when multiple rules fail', () => {
    const result = validateReplyText('Visit example.com or WhatsApp +91 98765 43210');
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.issues.map((issue) => issue.code)).toEqual(['phone_number', 'link']);
    }
  });

  it('rejects @mentions and detects digits for strict AI filtering', () => {
    expect(containsMention('@buyer check DM')).toBe(true);
    expect(containsMention('Hey @my.shop_1 check inbox')).toBe(true);
    expect(containsMention('DM sent to your inbox!')).toBe(false);

    const mentionResult = validateReplyText('Hey @buyer please check your DM!');
    expect(mentionResult.valid).toBe(false);
    if (!mentionResult.valid) {
      expect(mentionResult.issues.map((issue) => issue.code)).toEqual(['mention']);
    }

    expect(containsAnyDigit('Reply in 2 mins')).toBe(true);
    expect(containsAnyDigit('९८७')).toBe(true);
    expect(containsAnyDigit('Check your DM inbox!')).toBe(false);
  });
});
