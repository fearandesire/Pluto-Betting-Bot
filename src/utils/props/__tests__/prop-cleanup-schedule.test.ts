vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))

import { describe, expect, it, vi } from 'vitest'
import { InMemoryRedis } from '../../cache/redis-instance.js'
import {
	cleanupMinutes,
	DEFAULT_PROP_CLEANUP_TIME,
	isCleanupDue,
	normalizeCleanupTime,
	PROP_CLEANUP_OFF,
	parseCleanupScheduleInput,
	scheduleFromStored,
	utcDateKey,
} from '../prop-cleanup-schedule.js'
import { PropCleanupStore } from '../prop-cleanup-store.js'

describe('prop cleanup schedule rules', () => {
	it('defaults to 07:30 UTC, half an hour before the 08:00 UTC post', () => {
		expect(DEFAULT_PROP_CLEANUP_TIME).toBe('07:30')
		expect(cleanupMinutes(DEFAULT_PROP_CLEANUP_TIME)).toBe(7 * 60 + 30)
		expect(cleanupMinutes('08:00')).toBe(8 * 60)
	})

	it('normalizes and rejects times', () => {
		expect(normalizeCleanupTime('7:30')).toBe('07:30')
		expect(normalizeCleanupTime(' 17:05 ')).toBe('17:05')
		expect(normalizeCleanupTime('23:59')).toBe('23:59')
		expect(normalizeCleanupTime('24:00')).toBeNull()
		expect(normalizeCleanupTime('12:60')).toBeNull()
		expect(normalizeCleanupTime('noon')).toBeNull()
	})

	it('parses admin input into a stored time, default, or off', () => {
		expect(parseCleanupScheduleInput('8:15')).toEqual({
			ok: true,
			value: '08:15',
		})
		expect(parseCleanupScheduleInput('default')).toEqual({
			ok: true,
			value: '07:30',
		})
		expect(parseCleanupScheduleInput(' OFF ')).toEqual({
			ok: true,
			value: PROP_CLEANUP_OFF,
		})
		expect(parseCleanupScheduleInput('tomorrow')).toEqual({
			ok: false,
			problem: 'invalid_time',
		})
	})

	it('reads stored values as a schedule and falls back on bad data', () => {
		expect(scheduleFromStored(undefined)).toEqual({
			enabled: true,
			time: '07:30',
		})
		expect(scheduleFromStored('')).toEqual({ enabled: true, time: '07:30' })
		expect(scheduleFromStored('9:05')).toEqual({
			enabled: true,
			time: '09:05',
		})
		expect(scheduleFromStored('off')).toEqual({ enabled: false })
		expect(scheduleFromStored('garbage')).toEqual({
			enabled: true,
			time: '07:30',
		})
	})

	it('is due in its UTC minute, and at any later time when catching up', () => {
		const at = (iso: string) => new Date(iso)
		expect(isCleanupDue('07:30', at('2026-12-22T07:30:05Z'))).toBe(true)
		expect(isCleanupDue('07:30', at('2026-12-22T07:31:00Z'))).toBe(false)
		expect(isCleanupDue('07:30', at('2026-12-22T07:31:00Z'), true)).toBe(
			true,
		)
		expect(isCleanupDue('07:30', at('2026-12-22T07:29:00Z'), true)).toBe(
			false,
		)
		expect(isCleanupDue('07:30', at('2026-12-22T07:30:00Z'), true)).toBe(
			true,
		)
		expect(isCleanupDue('07:30', at('2026-12-22T09:00:00Z'), true)).toBe(
			true,
		)
		expect(isCleanupDue('not-a-time', at('2026-12-22T09:00:00Z'))).toBe(
			false,
		)
		expect(utcDateKey(at('2026-12-22T23:59:00Z'))).toBe('2026-12-22')
	})
})

describe('PropCleanupStore', () => {
	it('returns the shared default until a server saves its own schedule', async () => {
		const redis = new InMemoryRedis()
		const store = new PropCleanupStore(redis)
		expect(await store.getSchedule('guild-a')).toEqual({
			enabled: true,
			time: '07:30',
		})
		await store.setSchedule('guild-a', '09:15')
		expect(await store.getSchedule('guild-a')).toEqual({
			enabled: true,
			time: '09:15',
		})
		await store.setSchedule('guild-a', 'off')
		expect(await store.getSchedule('guild-a')).toEqual({ enabled: false })
		expect(await store.allSchedules()).toEqual({ 'guild-a': 'off' })
		expect(await store.getSchedule('guild-b')).toEqual({
			enabled: true,
			time: '07:30',
		})
	})

	it('claims one scheduled run per guild per UTC day', async () => {
		const redis = new InMemoryRedis()
		const store = new PropCleanupStore(redis)
		expect(await store.claimRun('guild-a', '2026-12-22')).toBe(true)
		expect(await store.claimRun('guild-a', '2026-12-22')).toBe(false)
		expect(await store.claimRun('guild-b', '2026-12-22')).toBe(true)
		expect(await store.claimRun('guild-a', '2026-12-23')).toBe(true)
	})
})
