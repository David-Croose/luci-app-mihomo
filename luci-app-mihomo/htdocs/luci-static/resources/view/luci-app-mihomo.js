"use strict";
"require view";
"require form";
"require rpc";
"require uci";

var callGetStatus = rpc.declare({
    object: 'luci-app-mihomo',
    method: 'getStatus',
    expect: {}
});

var callQuickStatus = rpc.declare({
    object: 'luci-app-mihomo',
    method: 'quickStatus',
    expect: {}
});

var callSetNode = rpc.declare({
    object: 'luci-app-mihomo',
    method: 'setNode',
    params: ['name'],
    expect: {}
});

var callUpdateSubscription = rpc.declare({
    object: 'luci-app-mihomo',
    method: 'updateSubscription',
    params: ['subscribe_url']
});

function formatBytes(bytes) {
    bytes = parseInt(bytes) || 0;
    if (bytes === 0) return '0 B';
    var k = 1024;
    var sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

return view.extend({
    load: function() {
        return Promise.all([
            callGetStatus()
        ]).then(function(results) {
            return results[0];
        }).catch(function() {
            return {
                proxy_node: 'Unknown',
                online: false,
                upload: '0',
                download: '0',
                total: '0',
                expire: '0',
                all_nodes: [],
                info_lines: []
            };
        });
    },

    render: function(data) {
        var m, s, o;
        // Read-only widgets read from this object so a subscription update
        // can refresh them in place without a full page reload.
        var state = data;

        // Keep the IPv6 warning in the map description so it uses the same
        // font as the subtitle above the form.
        m = new form.Map('mihomo', _('Mihomo Proxy'), [
            _('Transparent proxy based on mihomo (Clash Meta).'),
            E('br'),
            _('mihomo下挂终端不能上网时，请确认本路由器的LAN口的IPv6已关闭')
        ]);
        s = m.section(form.NamedSection, 'main', 'mihomo');
        s.anonymous = true;

        // Resolve the DOM widget in a way that works with both LuCI's
        // widget wrapper (.node) and a bare DOM element.
        var getWidgetDom = function(widget, section_id) {
            var el = widget && widget.getUIElement ? widget.getUIElement(section_id) : null;
            if (!el) return null;
            return el.node ? el.node : el;
        };

        // Rebuild the node dropdown. Used only on initial render and after a
        // subscription update (never by the 5s poll, which would disrupt the
        // user's interaction with the dropdown).
        var rebuildNodeOptions = function(section_id, nodes, currentVal) {
            var opt = s.getOption('selected_node');
            var dom = getWidgetDom(opt, section_id);
            var selectEl = null;
            if (dom && dom.nodeName === 'SELECT') selectEl = dom;
            else if (dom && dom.querySelector) selectEl = dom.querySelector('select');
            if (!selectEl) return;

            selectEl.innerHTML = '';
            (nodes || []).forEach(function(node) {
                var option = document.createElement('option');
                option.value = node;
                option.textContent = node;
                selectEl.appendChild(option);
            });
            if (currentVal && (nodes || []).indexOf(currentVal) === -1) {
                var option = document.createElement('option');
                option.value = currentVal;
                option.textContent = currentVal;
                selectEl.appendChild(option);
            }
            selectEl.value = currentVal || '';
            uci.set('mihomo', section_id, 'selected_node', currentVal || '');
        };

        // Update only the three live fields in place. The node dropdown value
        // is set without rebuilding its options, so a poll cannot interrupt
        // an in-progress selection.
        var refreshLiveFields = function(section_id, newData) {
            state = newData;

            var nodeOpt = s.getOption('selected_node');
            var nodeDom = getWidgetDom(nodeOpt, section_id);
            var selectEl = null;
            if (nodeDom && nodeDom.nodeName === 'SELECT') selectEl = nodeDom;
            else if (nodeDom && nodeDom.querySelector) selectEl = nodeDom.querySelector('select');

            if (selectEl) {
                var currentVal = newData.proxy_node || '';
                if (currentVal && selectEl.value !== currentVal) {
                    var found = false;
                    for (var i = 0; i < selectEl.options.length; i++) {
                        if (selectEl.options[i].value === currentVal) { found = true; break; }
                    }
                    if (!found) {
                        var option = document.createElement('option');
                        option.value = currentVal;
                        option.textContent = currentVal;
                        selectEl.appendChild(option);
                    }
                    // Never override a dropdown the user is interacting with.
                    if (document.activeElement !== selectEl)
                        selectEl.value = currentVal;
                }
            }

            var setReadonly = function(name, value) {
                var opt = s.getOption(name);
                var dom = getWidgetDom(opt, section_id);
                var input = (dom && dom.nodeName === 'INPUT') ? dom :
                    (dom && dom.querySelector ? dom.querySelector('input') : null);
                if (input && input.value !== value) input.value = value;
                else if (!input && opt && opt.setValue) opt.setValue(value);
            };

            var expireStr = (newData.expire && newData.expire !== '0')
                ? new Date(parseInt(newData.expire, 10) * 1000).toLocaleString()
                : _('Unknown');
            setReadonly('_expire', expireStr);
            var usedBytes = (parseInt(newData.upload, 10) || 0) + (parseInt(newData.download, 10) || 0);
            var totalBytes = parseInt(newData.total, 10) || 0;
            setReadonly('_traffic', formatBytes(usedBytes) + ' / ' +
                (totalBytes ? formatBytes(totalBytes) : _('Unknown')));
        };

        o = s.option(form.Flag, 'enabled', _('Enable Mihomo'), _('Start mihomo proxy and iptables rules on boot.'));
        o.rmempty = false;

        o = s.option(form.Value, 'subscribe_url', _('Subscription URL'), _('Clash subscription link for updating proxy nodes.'));
        o.datatype = 'string';
        o.placeholder = 'https://example.com/subscribe?token=xxx';

        o = s.option(form.Button, '_update_sub', _('Update Subscription'));
        o.inputtitle = _('Update Now');
        o.inputstyle = 'action';
        o.depends('enabled', '1');
        o.onclick = function(ev, section_id) {
            var self = this;
            var urlOpt = self.section.getOption('subscribe_url');
            var url = urlOpt ? urlOpt.formvalue(section_id) : '';
            if (!url || url === '') {
                alert(_('Please enter a subscription URL first'));
                return Promise.reject(new Error('No URL'));
            }

            // Disable the button while the backend downloads, restarts
            // mihomo and performs up to 30 API probes.
            var getBtnDom = function(widget) {
                if (!widget) return null;
                var el = widget.getUIElement ? widget.getUIElement(section_id) : null;
                if (!el) return null;
                return el.node ? el.node : el;
            };
            var btnDom = getBtnDom(this);
            if (btnDom && btnDom.nodeName === 'BUTTON') btnDom.disabled = true;
            var selfBtn = this;
            var restoreBtn = function() {
                var el = getBtnDom(selfBtn);
                if (el && el.nodeName === 'BUTTON') el.disabled = false;
            };

            return callUpdateSubscription(url).then(function(res) {
                restoreBtn();
                if (res && res.result === 'ok') {
                    // Re-run status and repopulate every dynamic control.
                    // A full page reload would discard unsaved edits in the
                    // other widgets, so update the DOM in place instead.
                    return callGetStatus().then(function(newData) {
                        // Subscription update may change the node list, so
                        // rebuild the dropdown here, then refresh live fields.
                        rebuildNodeOptions(section_id, newData.all_nodes, newData.proxy_node || '');
                        refreshLiveFields(section_id, newData);
                        alert(_('Subscription updated successfully'));
                    }).catch(function(err) {
                        alert(_('Subscription updated, but failed to refresh node list') + ': ' + (err.message || String(err)));
                    });
                } else {
                    var msg = (res && res.message) ? res.message : JSON.stringify(res);
                    alert(_('Update failed') + ': ' + msg);
                }
            }).catch(function(err) {
                restoreBtn();
                alert(_('Update failed') + ': ' + (err.message || String(err)));
            });
        };

        o = s.option(form.ListValue, 'selected_node', _('Current Node'));
        var nodeSet = {};
        if (data.all_nodes && data.all_nodes.length) {
            data.all_nodes.forEach(function(node) {
                o.value(node, node);
                nodeSet[node] = true;
            });
        }
        var currentVal = uci.get('mihomo', 'main', 'selected_node') || data.proxy_node || '';
        if (currentVal && !nodeSet[currentVal]) {
            o.value(currentVal, currentVal);
        }
        if (!currentVal || !data.all_nodes || !data.all_nodes.length) {
            o.value('', _('Unknown'));
        }
        o.cfgvalue = function(section_id) {
            var saved = uci.get('mihomo', section_id, 'selected_node');
            return saved || state.proxy_node || '';
        };
        o.write = function(section_id, value) {
            uci.set('mihomo', section_id, 'selected_node', value);
        };
        o.onchange = function(ev, section_id, value) {
            if (value && value !== state.proxy_node) {
                callSetNode(value).then(function() {
                    var msg = ev.target.parentNode.querySelector('.node-switch-msg');
                    if (!msg) {
                        msg = document.createElement('span');
                        msg.className = 'node-switch-msg';
                        msg.style.color = 'green';
                        msg.style.marginLeft = '10px';
                        ev.target.parentNode.appendChild(msg);
                    }
                    msg.textContent = '\u2713 ' + _('Switched');
                    setTimeout(function() {
                        if (msg) msg.textContent = '';
                    }, 3000);
                }).catch(function(err) {
                    console.error('[mihomo] setNode failed:', err);
                });
            }
        };

        o = s.option(form.Value, '_expire', _('Expire Time'));
        o.readonly = true;
        o.cfgvalue = function() {
            if (state.expire && state.expire !== '0') {
                return new Date(parseInt(state.expire) * 1000).toLocaleString();
            }
            return _('Unknown');
        };

        o = s.option(form.Value, '_traffic', _('Traffic'));
        o.readonly = true;
        o.cfgvalue = function() {
            var used = (parseInt(state.upload || 0)) + (parseInt(state.download || 0));
            var total = parseInt(state.total || 0);
            var usedStr = formatBytes(used);
            var totalStr = total ? formatBytes(total) : _('Unknown');
            return usedStr + ' / ' + totalStr;
        };

        // Proxy mode is intentionally hidden and forced to "rule" in the init
        // script; rule-based routing keeps domestic sites direct and only
        // sends foreign traffic through the selected node.

        // Log level, IPv6, Allow LAN and the three ports are intentionally
        // hidden. Their UCI values are left untouched on save; Allow LAN is
        // forced on in the init script so LAN clients always work.

        // Refresh the three live fields (current node / expire / traffic)
        // every 5 seconds via the lightweight quickStatus endpoint. This
        // avoids a full page reload after a node switch, and never rebuilds
        // the dropdown so an in-progress user selection is not overwritten.
        // Defer start with setTimeout so the view is fully rendered first;
        // keep m.render() as the direct return value of render().
        setTimeout(function() {
            var pollTimer = setInterval(function() {
                var nodeDom = getWidgetDom(s.getOption('selected_node'), 'main');
                var selectEl = null;
                if (nodeDom && nodeDom.nodeName === 'SELECT') selectEl = nodeDom;
                else if (nodeDom && nodeDom.querySelector) selectEl = nodeDom.querySelector('select');
                // Stop polling once this view has been removed from the DOM.
                if (!selectEl || !document.contains(selectEl)) {
                    clearInterval(pollTimer);
                    return;
                }
                callQuickStatus().then(function(newData) {
                    refreshLiveFields('main', newData);
                }).catch(function() {
                    // Ignore transient RPC failures; the next tick retries.
                });
            }, 5000);
        }, 1000);

        return m.render();
    }
});
