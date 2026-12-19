window.__ModuleLoader__.load({
  id: 'dsh-completion-check',
  factory(require) {
    const { createElement: h, useEffect, useId, useState } = require('react');
    const NS = 'dsh-completion-check';
    const SLOT = 'conversation.input.right';
    const PROJECTION = 'dshCompletionCheck';
    const COMMAND = 'commands/execute';
    const CONFIRMATION_MS = 8000;

    const dictionaries = {
      zh: {
        name: '结束检查', on: '已开启', off: '已关闭',
        unknown: '尚未收到此会话的设置状态。',
        readOnly: '当前会话没有执行开关命令的权限。',
        pending: '正在确认更改…', failed: '更改失败，请重试。',
        unconfirmed: '更改尚未确认，按钮显示上次同步的状态。',
        details: '本会话默认关闭。开启后从下一轮起由同一模型复核，不新建智能体，每轮最多续做一次。',
        limits: '不改动原生 Goal 或权限。',
        scoped: '已登记关联任务范围。', unscoped: '仅核验本会话的普通任务。', continued: '最近已触发续做。',
      },
      en: {
        name: 'Completion check', on: 'On', off: 'Off',
        unknown: 'The setting for this session has not been received yet.',
        readOnly: 'This session does not permit the toggle command.',
        pending: 'Confirming change…', failed: 'Could not change the setting. Try again.',
        unconfirmed: 'Change not confirmed. The button shows the last synced setting.',
        details: 'Off by default for this session. Starting next turn, the same model checks completion and may continue once per turn. No new agent is started.',
        limits: 'Native Goal and permissions stay unchanged.',
        scoped: 'A scope for associated tasks is registered.', unscoped: 'Checks ordinary tasks in this conversation only.', continued: 'A continuation was triggered recently.',
      },
    };

    const css = `
      .dsh-completion-check { position:relative; display:inline-flex; flex:none; }
      .dsh-completion-check__button { position:relative; display:grid; place-items:center;
        width:28px; height:28px; padding:0; border:0; border-radius:999px; corner-shape:round;
        background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; }
      .dsh-completion-check__button[aria-pressed="true"] { color:var(--dsw-alias-brand-primary);
        background:var(--dsw-alias-bg-layer-2); }
      .dsh-completion-check__button[aria-disabled="true"] { cursor:default; }
      .dsh-completion-check__button[aria-disabled="true"] > svg { opacity:.58; }
      .dsh-completion-check__button:focus-visible { outline:2px solid
        var(--dsw-alias-brand-primary); outline-offset:1px; }
      @media (hover:hover) {
        .dsh-completion-check__button:not([aria-disabled="true"]):hover { background:var(--dsw-alias-bg-layer-2); }
      }
      .dsh-completion-check__error { position:absolute; inset-block-start:0; inset-inline-end:0;
        display:grid; place-items:center; width:12px; height:12px; border-radius:50%; corner-shape:round;
        background:var(--dsw-alias-bg-overlay); color:var(--dsw-alias-label-primary);
        box-shadow:0 0 0 1px var(--dsw-alias-state-error-primary); font:700 10px/12px sans-serif; }
      .dsh-completion-check__tip { display:block; position:absolute; z-index:5; visibility:hidden;
        inset-inline-end:0; inset-block-end:calc(100% + 6px); inline-size:max-content;
        max-inline-size:min(240px,calc(100vw - 32px)); max-inline-size:min(240px,55cqw);
        padding:6px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; background:var(--dsw-alias-bg-overlay);
        color:var(--dsw-alias-label-primary); font-size:12px; line-height:17px; }
      .dsh-completion-check__tip::after { position:absolute; inset:100% 0 auto; height:6px; content:''; }
      .dsh-completion-check:not([data-dismissed]):is(:hover,:focus-within) .dsh-completion-check__tip { visibility:visible; }
      .dsh-completion-check__sr { position:absolute; width:1px; height:1px; overflow:hidden;
        clip-path:inset(50%); white-space:nowrap; }
    `;

    const enabledOf = value => typeof value?.enabled === 'boolean' ? value.enabled : undefined;
    const hasScopeOf = value => value?.hasScope === true;
    const hasContinued = value => Number.isSafeInteger(value?.lastContinuationSeq);
    const sessionState = snapshot => snapshot.subagent != null ? 'subagent'
      : snapshot.openState === 'open' && !snapshot.removed ? 'open' : 'unavailable';
    const identity = value => value;
    const idleSource = { getSnapshot: () => undefined, subscribe: () => () => {} };

    // This observable owns only transient UI feedback; the Host projection owns the setting.
    function bindToggle(session, isCurrent, execute, activeAttempts) {
      const projection = session.projections.faceOf(PROJECTION);
      const listeners = new Set();
      let feedback;
      let cancel;
      function publish(value) {
        feedback = value;
        for (const listener of listeners) listener();
      }

      return {
        clearConfirmedLate(marker) {
          if (feedback === marker && marker?.code === 'unconfirmed' && isCurrent()
              && enabledOf(projection.getSnapshot()) === marker.target) publish(undefined);
        },
        hooks: { completionChange: {
          getSnapshot: () => feedback,
          subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
          },
        } },
        toggle(displayed) {
          if (cancel || !isCurrent() || sessionState(session.getSnapshot()) !== 'open') return;
          const current = enabledOf(projection.getSnapshot());
          if (current === undefined || current !== displayed) return;
          const target = !current;
          const controller = new AbortController();
          let acknowledged = false;
          let unsubscribe = () => {};
          let timer;

          function settle(value, abort = false) {
            if (cancel !== stop) return; // Ignore any late result from an expired attempt.
            cancel = undefined;
            activeAttempts.delete(stop);
            clearTimeout(timer);
            unsubscribe();
            if (abort) controller.abort();
            publish(isCurrent() ? value === 'unconfirmed' ? { code: value, target } : value : undefined);
          }
          const stop = () => settle(undefined, true);
          const confirm = () => {
            if (!isCurrent()) stop();
            else if (acknowledged && enabledOf(projection.getSnapshot()) === target) settle(undefined);
          };

          cancel = stop; // Acquire synchronously, before rerender or RPC.
          activeAttempts.add(stop);
          unsubscribe = projection.subscribe(confirm);
          timer = setTimeout(() => settle('unconfirmed', true), CONFIRMATION_MS);
          publish('pending');
          void (async () => {
            try {
              const result = await execute(target, controller.signal);
              if (cancel !== stop) return;
              if (result.ok !== true || result.value?.result.kind !== 'success') {
                settle('failed');
                return;
              }
              acknowledged = true;
              confirm(); // The matching projection may have arrived before the RPC reply.
            } catch {
              settle('failed');
            }
          })();
        },
      };
    }

    function Glyph({ enabled }) {
      return h('svg', {
        viewBox: '0 0 20 20', width: 18, height: 18, 'aria-hidden': true, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'M15.6 6.1a6.6 6.6 0 1 0 .8 5.6m-.4-8.2v3.4h-3.4' }),
      h('path', { d: enabled === true ? 'm7.3 10.1 1.9 1.9 3.5-4' : 'M8.2 10.2h3.6' }));
    }

    function CompletionToggle({ sessionId, useProjection, useSession, useAccess, useCompletionChange, t, toggle, clearConfirmedLate, refreshSetting }) {
      const infoId = useId();
      const [dismissed, setDismissed] = useState(false);
      const mode = useSession(sessionState);
      const enabled = useProjection(PROJECTION, enabledOf);
      useEffect(() => {
        if (mode === 'open' && enabled === undefined) refreshSetting?.();
      }, [mode, enabled, refreshSetting]);
      const hasScope = useProjection(PROJECTION, hasScopeOf);
      const continued = useProjection(PROJECTION, hasContinued);
      const allowed = useAccess(COMMAND) === true;
      const report = useCompletionChange(identity);
      const lateConfirmed = report?.code === 'unconfirmed' && enabled === report.target;
      useEffect(() => {
        if (lateConfirmed) clearConfirmedLate?.(report);
      }, [lateConfirmed, report, clearConfirmedLate]);
      const feedback = lateConfirmed ? undefined : report?.code ?? report;
      if (mode === 'subagent' || !sessionId) return null;
      const pending = feedback === 'pending';
      const error = feedback === 'failed' || feedback === 'unconfirmed';
      const unavailable = mode !== 'open' || enabled === undefined || !toggle;
      const confirmed = unavailable ? undefined : enabled;
      const disabled = !allowed || unavailable || pending;
      const status = unavailable ? t('unknown') : `${t('name')}: ${t(enabled ? 'on' : 'off')}`;
      const description = [status, !allowed && t('readOnly'), feedback && t(feedback), t('details'),
        t('limits'), !unavailable && t(hasScope ? 'scoped' : 'unscoped'), !unavailable && continued && t('continued')]
        .filter(Boolean).join(' ');
      return h('span', {
        className: 'dsh-completion-check', 'data-dismissed': dismissed ? '' : undefined,
        onPointerEnter: () => setDismissed(false), onFocus: () => setDismissed(false),
      }, h('style', null, css), h('button', {
        type: 'button', className: 'dsh-completion-check__button',
        'aria-label': t('name'), 'aria-describedby': infoId, 'aria-pressed': confirmed,
        'aria-disabled': disabled, 'aria-busy': pending,
        onClick: event => {
          setDismissed(false);
          if (!disabled && event.detail < 2) toggle(enabled);
        },
        onKeyDown: event => {
          if (event.key === 'Escape' && !dismissed) { event.stopPropagation(); setDismissed(true); }
        },
      }, h(Glyph, { enabled: confirmed }), error && h('span', {
        className: 'dsh-completion-check__error', 'aria-hidden': true,
      }, '!')), h('span', { id: infoId, className: 'dsh-completion-check__tip', role: 'tooltip' }, description),
      h('span', { className: 'dsh-completion-check__sr', role: 'status' }, feedback ? t(feedback) : ''));
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'completion check: locale');
        ctx.slots.inject(SLOT, () => {
          const controls = new WeakMap(); // One in-flight action per live Session binding, across slot remounts.
          const activeAttempts = new Set();
          let active = true;
          const dispose = ctx.slots.register({
            name: SLOT, id: NS, order: 7, locale: NS,
            inject(sessionId) {
              const binding = ctx.sessions.binding(sessionId);
              if (!binding) return { hooks: { completionChange: idleSource } };
              let control = controls.get(binding);
              if (!control) {
                control = bindToggle(binding.session, () => active && ctx.sessions.binding(sessionId) === binding,
                  (target, signal) => ctx.remote.commands.execute(sessionId,
                    `/completion-check ${target ? 'on' : 'off'}`, [], signal), activeAttempts);
                // An already-open Client may predate this plugin's registered projection.
                let refreshed = false;
                control.refreshSetting = () => {
                  if (refreshed || !active || ctx.sessions.binding(sessionId) !== binding) return;
                  refreshed = true;
                  void ctx.sessions.refreshProjections(sessionId).catch(() => {});
                };
                controls.set(binding, control);
              }
              return control;
            },
          }, CompletionToggle);
          return () => {
            active = false;
            for (const cancel of activeAttempts) cancel();
            return dispose();
          };
        });
      },
    };
  },
});
