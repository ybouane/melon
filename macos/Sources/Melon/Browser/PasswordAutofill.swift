import Foundation

/// The content-script side of the password manager. Melon runs Chromium in Mode B (bare WebContents, no
/// Browser), so the renderer's built-in password agent isn't wired to any UI; instead we inject a small
/// script after each page load that (1) AUTOFILLS a saved credential into the login form and (2) CAPTURES a
/// submitted login into the page's localStorage so the NEXT load on that origin can offer to save it.
///
/// The script is one expression evaluating to a JS OBJECT — the engine JSON-encodes the result, so we
/// return `{pending: {...}|null}` and parse it on the Swift side (returning a pre-stringified string would
/// double-encode). `creds` is the JSON array of saved logins for the page's origin, injected by Swift.
enum PasswordAutofill {
    struct Pending { let username: String; let password: String }

    /// The security origin a browser keys credentials on: `scheme://host[:port]`.
    static func origin(of url: URL) -> String? {
        guard let scheme = url.scheme, scheme == "http" || scheme == "https", let host = url.host else { return nil }
        if let port = url.port { return "\(scheme)://\(host):\(port)" }
        return "\(scheme)://\(host)"
    }

    /// Build the injected script for an origin's saved credentials (each `{u, p}`).
    static func script(creds: [(username: String, password: String)]) -> String {
        let arr = creds.map { ["u": $0.username, "p": $0.password] }
        let json = (try? String(data: JSONSerialization.data(withJSONObject: arr), encoding: .utf8)) ?? "[]"
        return """
        (function(creds){
          try {
            var pending = null;
            try { var raw = localStorage.getItem('__melon_pending_login');
              if (raw) { pending = JSON.parse(raw); localStorage.removeItem('__melon_pending_login'); } } catch(e){}
            function setVal(el,v){ if(!el) return; try{ el.focus(); }catch(e){}
              var d=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value');
              if(d&&d.set){ d.set.call(el,v); } else { el.value=v; }
              el.dispatchEvent(new Event('input',{bubbles:true}));
              el.dispatchEvent(new Event('change',{bubbles:true})); }
            function userFieldNear(pw){
              var ins=Array.prototype.slice.call(document.querySelectorAll('input'));
              var pi=ins.indexOf(pw);
              for(var i=pi-1;i>=0;i--){ var t=(ins[i].type||'text').toLowerCase();
                if(t==='text'||t==='email'||t==='tel'||t===''){ return ins[i]; } }
              return document.querySelector('input[autocomplete=username],input[name*=user i],input[name*=email i],input[id*=user i],input[id*=email i]');
            }
            if (creds && creds.length) { try {
              var pw=document.querySelector('input[type=password]');
              if (pw && !pw.value) { var c=creds[0]; var uf=userFieldNear(pw);
                if(uf && c.u){ setVal(uf,c.u); } setVal(pw,c.p); }
            } catch(e){} }
            if (!window.__melonPwCap){ window.__melonPwCap=true;
              var grab=function(){ try {
                var pw=document.querySelector('input[type=password]'); if(!pw||!pw.value) return;
                var uf=userFieldNear(pw); var user=(uf&&uf.value)||'';
                localStorage.setItem('__melon_pending_login', JSON.stringify({u:user,p:pw.value}));
              } catch(e){} };
              document.addEventListener('submit', grab, true);
              document.addEventListener('click', function(e){ var t=e.target;
                if(t && (t.type==='submit' || (t.tagName==='BUTTON' && t.type!=='button'))) grab(); }, true);
              window.addEventListener('beforeunload', grab, true);
            }
            return { pending: pending };
          } catch(e){ return { pending: null }; }
        })(\(json))
        """
    }

    /// Parse the script's JSON-encoded result into a pending captured login (or nil).
    static func parsePending(_ result: String?) -> Pending? {
        guard let result, let data = result.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let p = obj["pending"] as? [String: Any],
              let password = p["p"] as? String, !password.isEmpty else { return nil }
        let username = (p["u"] as? String) ?? ""
        return Pending(username: username, password: password)
    }
}
