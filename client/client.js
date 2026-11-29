/**
 * Browser half of the remote-approval bundle: the "Away mode" row in
 * Settings -> General.
 *
 * Plain browser JS on purpose: DSH serves this file as-is to the Web page, so
 * it only registers a lazy CommonJS factory on the page's module loader
 * (React comes from the page's module table) and needs no build step.
 *
 * The row edits the two volatile Config fields the Host projects into
 * Settings, `away` and `awayUntil`, through the shared config form
 * (`ctx.configForms`). Every transition is one atomic `mutate()` carrying both
 * paths, so a switch can never leave the namespace half-written.
 */
window.__ModuleLoader__.load({
  id: 'dsh-remote-approval',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;

    /** Profile entry id from cordis.patch.yml: the settings namespace this row edits. */
    const NAMESPACE = 'dsh-remote-approval';
    /** Client locale namespace for this row's copy. */
    const LOCALE_NAMESPACE = 'remoteApproval';
    /** Default away window when the switch turns on: one hour, as `/away` defaults to. */
    const DEFAULT_AWAY_MS = 60 * 60 * 1000;
    /** id of the caption paragraph, so the switch keeps an accessible description. */
    const DESCRIPTION_ID = 'dsh-remote-approval-away-description';

    /** Row copy. It is registered under LOCALE_NAMESPACE; locale/*.json only carry bundle metadata. */
    const MESSAGES = Object.freeze({
      en: Object.freeze({
        title: 'Away mode',
        description: 'Sandbox escalations go to your paired phone.',
        until: 'Until {time}',
        noDeadline: 'No deadline',
        denyNote: 'Unanswered requests are denied after the delivery timeout.',
        unavailable: 'Settings are unavailable for this plugin.',
        readonly: 'Settings are read-only in this deployment.',
        saveFailed: 'Could not save the away setting.',
      }),
      zh: Object.freeze({
        title: '离开模式',
        description: '沙箱升级请求会发送到你的配对手机。',
        until: '截止 {time}',
        noDeadline: '无截止时间',
        denyNote: '未答复的请求会在送达超时后被拒绝。',
        unavailable: '此插件的设置当前不可用。',
        readonly: '此部署中的设置为只读。',
        saveFailed: '无法保存离开模式设置。',
      }),
    });

    /** @param {number} value @returns {string} two-digit zero-padded number. */
    function pad2(value) {
      return String(value).padStart(2, '0');
    }

    /**
     * Render a deadline the way `src/away.js` formats the model-visible window:
     * `18:00` when it falls today, `2026-11-29 09:00` otherwise. Local time.
     * @param {number} until Epoch milliseconds.
     * @param {number} nowMs Current epoch milliseconds (same-day check).
     * @returns {string}
     */
    function formatDeadline(until, nowMs) {
      const deadline = new Date(until);
      if (Number.isNaN(deadline.getTime())) return '';
      const now = new Date(nowMs);
      const time = `${pad2(deadline.getHours())}:${pad2(deadline.getMinutes())}`;
      const sameDay =
        deadline.getFullYear() === now.getFullYear() &&
        deadline.getMonth() === now.getMonth() &&
        deadline.getDate() === now.getDate();
      if (sameDay) return time;
      return `${deadline.getFullYear()}-${pad2(deadline.getMonth() + 1)}-${pad2(deadline.getDate())} ${time}`;
    }

    /**
     * Whether the Host would route now. An explicit `away` wins (with its
     * deadline, when it has one); while it has never been written, the legacy
     * `armed` flag is the live state. The Host derives its own state the same
     * way, so a stale `away: true` from a previous run never shows as on.
     * @param {{ status: string, value?: { away?: unknown, armed?: unknown, awayUntil?: unknown } }} snapshot
     * @param {number} nowMs
     * @returns {boolean}
     */
    function isAwayOn(snapshot, nowMs) {
      const value = snapshot.value;
      if (snapshot.status !== 'ready' || value === null || typeof value !== 'object') return false;
      const explicit = value.away;
      if (explicit === undefined || explicit === null) return value.armed === true;
      if (explicit !== true) return false;
      const until = typeof value.awayUntil === 'number' && Number.isFinite(value.awayUntil) ? value.awayUntil : 0;
      return until === 0 || until > nowMs;
    }

    /**
     * Write one away transition for both volatile fields under one revision
     * fence, so the Host never observes `away: true` with a dead `awayUntil`
     * (or the reverse).
     * @param {{ mutate: (ops: readonly object[]) => Promise<boolean> }} form
     * @param {boolean} on
     * @returns {Promise<boolean>} whether the Host accepted the write.
     */
    function writeAway(form, on) {
      return form.mutate([
        { op: 'set', path: ['away'], value: on },
        { op: 'set', path: ['awayUntil'], value: on ? Date.now() + DEFAULT_AWAY_MS : 0 },
      ]);
    }

    /** Row chrome; spacing and type copied from the shipped General rows, colors from theme tokens. */
    const ROW_STYLE = Object.freeze({
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 24,
      padding: '16px 0',
      borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
    });
    const TEXT_STYLE = Object.freeze({ minWidth: 0 });
    const TITLE_STYLE = Object.freeze({ fontSize: 14, lineHeight: '20px' });
    const DESCRIPTION_STYLE = Object.freeze({
      marginTop: 4,
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
      lineHeight: '18px',
    });
    const ERROR_STYLE = Object.freeze({
      marginTop: 4,
      color: 'var(--dsw-alias-state-error-primary)',
      fontSize: 12,
      lineHeight: '18px',
    });

    /**
     * The switch capsule. Visual state keys off `aria-checked` in the host
     * primitive; inline styles cannot target that pseudo-state, so the same
     * two-state look is derived from the checked flag here.
     * @param {boolean} on
     * @param {boolean} disabled
     * @param {boolean} focusVisible
     * @returns {object}
     */
    function switchStyle(on, disabled, focusVisible) {
      return {
        boxSizing: 'border-box',
        position: 'relative',
        flex: '0 0 auto',
        width: 36,
        height: 20,
        padding: 2,
        border: 0,
        borderRadius: 999,
        // Fallbacks only name other --dsw-alias-* tokens, so a palette that omits
        // the specialized switch tokens still gets a themed track.
        background: on
          ? 'var(--dsw-alias-brand-primary)'
          : 'var(--dsw-alias-border-l3, var(--dsw-alias-border-l2))',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        outline: focusVisible
          ? '2px solid var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary))'
          : 'none',
        outlineOffset: focusVisible ? 2 : 0,
        transition: 'background 120ms ease',
      };
    }

    /**
     * @param {boolean} on
     * @returns {object}
     */
    function thumbStyle(on) {
      return {
        display: 'block',
        width: 16,
        height: 16,
        borderRadius: '50%',
        background: on
          ? 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base))'
          : 'var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-base))',
        transform: on ? 'translateX(16px)' : 'none',
        transition: 'transform 120ms ease',
      };
    }

    /**
     * One General-settings row: the switch, what it does, and (while on) the
     * away window plus the fail-closed note. A read-only namespace disables the
     * switch and says why.
     * @param {{
     *   useAway: (selector: (value: unknown) => unknown) => { status: string, value?: object, writable?: boolean },
     *   setAway: (on: boolean) => Promise<boolean>,
     *   t: (key: string, params?: Record<string, unknown>) => string,
     * }} props
     * @returns {object} React element.
     */
    function AwayRow({ useAway, setAway, t }) {
      const snapshot = useAway(value => value);
      const [busy, setBusy] = React.useState(false);
      const [failed, setFailed] = React.useState(false);
      const [focusVisible, setFocusVisible] = React.useState(false);

      const nowMs = Date.now();
      const ready = snapshot.status === 'ready';
      const writable = snapshot.writable === true;
      const on = isAwayOn(snapshot, nowMs);
      const rawUntil = snapshot.value === null || typeof snapshot.value !== 'object'
        ? 0
        : snapshot.value.awayUntil;
      const until = typeof rawUntil === 'number' && Number.isFinite(rawUntil) ? rawUntil : 0;
      const disabled = !ready || !writable || busy;

      let reason = null;
      if (snapshot.status === 'unavailable') reason = t('unavailable');
      else if (ready && !writable) reason = t('readonly');

      const toggle = () => {
        if (disabled) return;
        setFailed(false);
        setBusy(true);
        setAway(!on).then(
          accepted => { setFailed(!accepted); },
          () => { setFailed(true); },
        ).finally(() => { setBusy(false); });
      };

      const children = [
        h('div', { key: 'text', style: TEXT_STYLE },
          h('div', { style: TITLE_STYLE }, t('title')),
          h('div', { id: DESCRIPTION_ID, style: DESCRIPTION_STYLE }, t('description')),
          on && h('div', { key: 'deadline', style: DESCRIPTION_STYLE },
            until === 0 ? t('noDeadline') : t('until', { time: formatDeadline(until, nowMs) })),
          on && h('div', { key: 'deny', style: DESCRIPTION_STYLE }, t('denyNote')),
          reason !== null && h('div', { key: 'reason', style: DESCRIPTION_STYLE }, reason),
          failed && h('div', { key: 'failed', role: 'alert', style: ERROR_STYLE }, t('saveFailed')),
        ),
        h('button', {
          key: 'switch',
          type: 'button',
          role: 'switch',
          'aria-checked': on,
          'aria-label': t('title'),
          'aria-describedby': DESCRIPTION_ID,
          ...(reason === null ? {} : { title: reason }),
          disabled,
          onClick: toggle,
          onFocus: event => {
            try {
              setFocusVisible(event.currentTarget.matches(':focus-visible'));
            } catch {
              setFocusVisible(true);
            }
          },
          onBlur: () => { setFocusVisible(false); },
          style: switchStyle(on, disabled, focusVisible),
        }, h('span', { style: thumbStyle(on) })),
      ];

      return h('div', { style: ROW_STYLE }, children);
    }

    return {
      /** Browser services this plugin needs; all are declared, never imported. */
      inject: ['slots', 'locale', 'configForms'],
      /**
       * Register the row while the Host serves the plugin's settings namespace.
       * @param {*} ctx Client plugin context.
       */
      apply(ctx) {
        const form = ctx.configForms.get(NAMESPACE);

        ctx.effect(
          () => ctx.locale.register(LOCALE_NAMESPACE, MESSAGES),
          'remote-approval: away row copy',
        );

        ctx.effect(
          () => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('settings.general.item', () =>
            ctx.slots.register({
              name: 'settings.general.item',
              id: 'remote-approval',
              order: 50,
              // The General section projects no label (it only stacks rows), but the
              // option is part of the registration contract; the row renders its own
              // localized title.
              label: 'Away mode',
              locale: LOCALE_NAMESPACE,
              // Registration inject face: the renderer CALLS this factory. `hooks`
              // is the reserved compartment, so `{ away: form }` reaches the
              // component as the `useAway(selector)` hook.
              inject: () => ({
                hooks: { away: form },
                /** @param {boolean} on @returns {Promise<boolean>} */
                setAway: on => writeAway(form, on),
              }),
            }, AwayRow))),
          'remote-approval: away settings row',
        );
      },
    };
  },
});
