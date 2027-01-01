import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { agyTranscript, copyTranscript } from '../src/transcript.ts'
import { agyConversation, asked, temporaryDirectory } from './helpers.ts'

test('updates an older copy but never overwrites one that diverged', (t) => {
  const root = temporaryDirectory(t)
  const source = join(root, 'a', 'projects', 'slug', 'id.jsonl')
  const copy = join(root, 'b', 'projects', 'slug', 'id.jsonl')
  mkdirSync(join(root, 'a', 'projects', 'slug'), { recursive: true })

  writeFileSync(source, 'one\n')
  copyTranscript(source, join(root, 'a'), join(root, 'b'))
  writeFileSync(source, 'one\ntwo\n')
  copyTranscript(source, join(root, 'a'), join(root, 'b'))
  assert.equal(readFileSync(copy, 'utf8'), 'one\ntwo\n')

  writeFileSync(copy, 'one\nother\n')
  assert.throws(() => {
    copyTranscript(source, join(root, 'a'), join(root, 'b'))
  }, /continued separately/)
  assert.equal(readFileSync(copy, 'utf8'), 'one\nother\n')
  assert.throws(() => {
    copyTranscript(join(root, 'gone.jsonl'), join(root, 'a'), join(root, 'b'))
  }, /never saved or was deleted/)
})

test('copies nothing but conversations of the account', (t) => {
  const root = temporaryDirectory(t)
  mkdirSync(join(root, 'a', 'projects', 'slug'), { recursive: true })
  writeFileSync(join(root, 'settings.json'), '{}')
  writeFileSync(join(root, 'a', 'history.jsonl'), 'x')
  for (const path of [
    'settings.json',
    'a/history.jsonl',
    'a/projects/slug/../../../settings.json',
  ]) {
    assert.throws(() => {
      copyTranscript(`${root}/${path}`, join(root, 'a'), join(root, 'b'))
    }, /Not a conversation/)
  }
  assert.equal(existsSync(join(root, 'b')), false)
})

test('reads nothing but the file of the agy conversation', (t) => {
  const root = temporaryDirectory(t)
  const brain = join(root, 'brain')
  process.env['MTHOP_AGY_BRAIN'] = brain
  const file = agyConversation(brain, 'id', [asked(0, 'the request')])
  assert.equal(agyTranscript('id'), file)

  const outside = agyConversation(root, 'outside', [asked(0, 'not this one')])
  symlinkSync(join(root, 'outside'), join(brain, 'linked-folder'))
  mkdirSync(join(brain, 'linked-file', '.system_generated', 'logs'), { recursive: true })
  symlinkSync(
    outside,
    join(brain, 'linked-file', '.system_generated', 'logs', 'transcript_full.jsonl'),
  )
  for (const id of ['linked-folder', 'linked-file']) {
    assert.throws(() => agyTranscript(id), /Not an agy conversation file/)
  }
  assert.throws(() => agyTranscript('../outside'), /Invalid conversation id/)
  assert.throws(() => agyTranscript('gone'), /was not found/)
})
