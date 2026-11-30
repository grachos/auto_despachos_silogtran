// Stateful PRADO form: keeps the field map a browser would submit, runs CAutoComplete suggestions,
// event-triggered callbacks and postbacks, and applies X-PRADO-ACTIONS setValue/pagestate updates.
// Runs inside client.enqueue() callers; never enqueues itself.
import * as cheerio from 'cheerio';
import { formFields } from './client.js';

const ACTIONS_RE = /<!--X-PRADO-ACTIONS-->([\s\S]*?)<!--\/\/X-PRADO-ACTIONS-->/;
const PAGESTATE_RE = /<!--X-PRADO-PAGESTATE-->([\s\S]*?)<!--\/\/X-PRADO-PAGESTATE-->/;

export class PradoPage {
  constructor(client, page) {
    this.client = client;
    this.load(page);
  }

  load(page) {
    this.url = page.url;
    this.html = page.text;
    const { form, data } = formFields(page.text);
    this.action = new URL(form.attr('action') || page.url, page.url).href;
    this.fields = data; // enabled fields only, like a browser submit
    const $ = cheerio.load(page.text);
    this.ids = new Map(); // lowercase id -> field name
    $('[id][name]').each((_, el) => this.ids.set(el.attribs.id.toLowerCase(), el.attribs.name));
    // Disabled controls: a browser leaves them out of a normal submit (postback) but PRADO's callback serializer (Prototype.js
    // Form.serialize with disabled controls included) sends them. Captured 2026-11-30: callbacks carried genera_orden/genera_remesa,
    // vehiculo_codigo, Peso_manifiesto, Flete... while "Aceptar"/"Grabar" did not.
    this.disabled = new Map(); // field name -> value
    $('form').first().find('input, select, textarea').each((_, el) => {
      const $el = $(el);
      const name = $el.attr('name');
      if (!name || !$el.is('[disabled]')) return;
      const type = ($el.attr('type') || '').toLowerCase();
      if (el.tagName === 'input' && ['submit', 'button', 'image', 'reset'].includes(type)) return;
      if (['checkbox', 'radio'].includes(type)) {
        if ($el.is('[checked]')) this.disabled.set(name, $el.attr('value') ?? 'on');
      } else if (el.tagName === 'select') {
        const sel = $el.find('option[selected]').first();
        const op = sel.length ? sel : $el.find('option').first();
        this.disabled.set(name, op.attr('value') ?? op.text());
      } else if (el.tagName === 'textarea') this.disabled.set(name, $el.text());
      else this.disabled.set(name, $el.attr('value') ?? '');
    });
  }

  // What a PRADO callback request carries: the enabled fields plus the disabled ones (see load()), and NOT what the browser leaves
  // out of an XHR (captured 2026-11-30 from a real Empresas dispatch): the tab-panel index hidden field (`..._enturnamiento_1`, only
  // a normal submit carries it; sending it as 0 while an Empresas plate is picked tells the server «Vehículos Activos») and
  // PRADO_POSTBACK_PARAMETER.
  callbackFields() {
    const all = { ...Object.fromEntries(this.disabled), ...this.fields };
    for (const k of Object.keys(all)) if (/^ctl0_MainModule_\w+_\d+$/.test(k) || k === 'PRADO_POSTBACK_PARAMETER' || k === 'PRADO_CALLBACK_PARAMETER') delete all[k];
    return all;
  }

  $() {
    return cheerio.load(this.html);
  }

  // Current rendered value of an input (also disabled ones).
  value(id) {
    return this.$()(`#${id}`).attr('value')?.trim() || '';
  }

  async postback(target, extra = {}) {
    const body = { ...this.fields, PRADO_POSTBACK_TARGET: target, ...extra };
    this.lastPostbackSent = body; // kept for the read-only diagnostic (what the last postback actually carried)
    const page = await this.client.request(this.action, { method: 'POST', form: body });
    this.load(page);
    return page;
  }

  // Generic callback (TEventTriggeredCallback etc.); returns the applied field names.
  async callback(target) {
    const res = await this.client.request(this.action, {
      method: 'POST',
      // The page's TEventTriggeredCallback sends the target in both PRADO fields and no callback parameter (captured from Chrome).
      form: { ...this.callbackFields(), PRADO_CALLBACK_TARGET: target, PRADO_POSTBACK_TARGET: target },
      ajax: true,
    });
    return this.applyCallback(res.text);
  }

  applyCallback(text) {
    const applied = [];
    const ps = PAGESTATE_RE.exec(text);
    if (ps) this.fields.PRADO_PAGESTATE = ps[1];
    const m = ACTIONS_RE.exec(text);
    if (!m) return applied;
    let actions = [];
    try {
      actions = JSON.parse(m[1]);
    } catch {
      return applied;
    }
    for (const action of actions) {
      // The server can lock/unlock controls (["id","disabled",true]): a locked control stays on the page (and in callbacks) but a
      // normal submit no longer carries it.
      const attr = action?.['Prado.Element.setAttribute'];
      if (attr && String(attr[1]).toLowerCase() === 'disabled') {
        const n = this.ids.get(String(attr[0]).toLowerCase());
        const on = attr[2] === true || attr[2] === 'true' || attr[2] === 'disabled';
        if (n && on && n in this.fields) { this.disabled.set(n, this.fields[n]); delete this.fields[n]; }
        else if (n && !on && this.disabled.has(n)) { this.fields[n] = this.disabled.get(n); this.disabled.delete(n); }
        continue;
      }
      const set = action?.['Prado.Element.setValue'];
      if (!set) continue;
      const name = this.ids.get(String(set[0]).toLowerCase());
      if (name && name in this.fields) {
        this.fields[name] = set[1];
        applied.push(name);
      } else if (name && this.disabled.has(name)) {
        this.disabled.set(name, set[1]);
        applied.push(name);
      }
    }
    return applied;
  }

  // CAutoComplete suggestions -> [{ attrs, cells }]; attrs are the values copied on selection.
  async suggest(name, text) {
    this.fields[name] = text;
    const res = await this.client.request(this.action, {
      method: 'POST',
      form: {
        ...this.callbackFields(),
        PRADO_CALLBACK_TARGET: name,
        PRADO_POSTBACK_TARGET: name,
        PRADO_CALLBACK_PARAMETER: JSON.stringify([text, 0, '__CAutoComplete_onSuggest__']),
      },
      ajax: true,
    });
    this.applyCallback(res.text);
    const $ = cheerio.load(res.text);
    return $('li[title="false"]')
      .toArray()
      .map((li) => {
        const { title, ...attrs } = li.attribs;
        const cells = $(li).find('td').toArray().map((td) => $(td).text().replace(/\s+/g, ' ').trim());
        return { attrs, cells };
      });
  }

  // Copies a suggestion's attributes into the fields the browser would have (enabled ones only).
  select(result) {
    for (const [attr, value] of Object.entries(result.attrs)) {
      const isHidden = attr.endsWith('_idhidden');
      const base = this.ids.get(isHidden ? attr.slice(0, -'_idhidden'.length) : attr);
      const name = isHidden && base ? `${base}$IDHidden` : base;
      if (name && name in this.fields) this.fields[name] = value;
    }
  }

  // EventTargets of TEventTriggeredCallback bound to `event` on control `controlId` (document order).
  triggers(controlId, event, fallback = []) {
    const found = [];
    for (const m of this.html.matchAll(/TEventTriggeredCallback\(\{([^;]*?)\}\);/g)) {
      const body = m[1];
      if (!body.includes(controlId) || !body.includes(`'${event}'`)) continue;
      const target = /'EventTarget':'([^']+)'/.exec(body)?.[1];
      if (target) found.push(target);
    }
    return found.length ? found : fallback;
  }

  // EventTarget of the TButton bound to a ValidationGroup (ctlN numbers can change between versions).
  buttonByGroup(group, fallback) {
    for (const m of this.html.matchAll(/TButton\(\{([^;]*?)\}\);/g)) {
      if (!m[1].includes(`'ValidationGroup':'${group}'`)) continue;
      const target = /'EventTarget':'([^']+)'/.exec(m[1])?.[1];
      if (target) return target;
    }
    return fallback;
  }
}
