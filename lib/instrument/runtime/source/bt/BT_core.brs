#if BT_AGENT
' brighttest instrument runtime: state serializer (STA-S-T1, app-state-devtools.md 4.6).

function BT_capsDefault() as object
    return { depth: 6, arrayItems: 50, stringBytes: 2048 }
end function

function BT_capsFrom(cfg as dynamic) as object
    caps = BT_capsDefault()
    if type(cfg) = "roAssociativeArray" and type(cfg.caps) = "roAssociativeArray" then
        for each k in caps
            v = cfg.caps[k]
            if (type(v) = "Integer" or type(v) = "roInt" or type(v) = "roInteger") and v > 0 then caps[k] = v
        end for
    end if
    return caps
end function

function BT_pubInt(cfg as dynamic, key as string, def as integer, lo as integer, hi as integer) as integer
    if type(cfg) = "roAssociativeArray" and type(cfg.publish) = "roAssociativeArray" then
        v = cfg.publish[key]
        if (type(v) = "Integer" or type(v) = "roInt" or type(v) = "roInteger") and v >= lo and v <= hi then return v
    end if
    return def
end function

function BT_pubMaxBytes(cfg as dynamic) as integer
    return BT_pubInt(cfg, "maxBytes", 65536, 1024, 1048576)
end function

function BT_pubIntervalMs(cfg as dynamic) as integer
    return BT_pubInt(cfg, "intervalMs", 500, 100, 60000)
end function

sub BT_mark(trunc as object, path as string, kind as string)
    n = trunc.count()
    if n < 200 then
        trunc.push(path + ":" + kind)
    else if n = 200 then
        trunc.push("...")
    end if
end sub

function BT_isSecretKey(key as string) as boolean
    k = LCase(key)
    for each frag in ["token", "password", "passwd", "secret", "sessionid", "authorization", "apikey", "api_key"]
        if Instr(1, k, frag) > 0 then return true
    end for
    return false
end function

' Pattern forms: "a.b.c" (exact) and "a.b.*" (everything below a.b). Case-insensitive. "[i]" reads as ".i" on both sides.
function BT_redactMatch(path as string, patterns as dynamic) as boolean
    if type(patterns) <> "roArray" then return false
    p = LCase(path).Replace("[", ".").Replace("]", "")
    ' each pattern is normalized once and kept in m.btRn (patterns come from the config, so the table stays small)
    if m.btRn = invalid then m.btRn = {}
    for each pat in patterns
        if type(pat) = "String" or type(pat) = "roString" then
            q = m.btRn[pat]
            if q = invalid then q = LCase(pat).Replace("[", ".").Replace("]", "") : m.btRn[pat] = q
            if Right(q, 2) = ".*" then
                if Left(p, Len(q) - 1) = Left(q, Len(q) - 1) then return true
            else if p = q then
                return true
            end if
        end if
    end for
    return false
end function

function BT_serialize(v as dynamic, caps as object, path as string, depth as integer, trunc as object, redact as dynamic) as dynamic
    t = type(v)
    if v = invalid then return invalid
    if t = "roAssociativeArray" then
        if depth >= caps.depth then
            BT_mark(trunc, path, "depth")
            return "$truncated:depth"
        end if
        keys = []
        for each k in v
            keys.push(k)
        end for
        keys.sort()
        out = {}
        for each k in keys
            kp = path + "." + k
            if BT_isSecretKey(k) or BT_redactMatch(kp, redact) then
                out[k] = "<redacted:" + k + ">"
            else
                out[k] = BT_serialize(v[k], caps, kp, depth + 1, trunc, redact)
            end if
        end for
        return out
    else if t = "roArray" or t = "roList" then
        if depth >= caps.depth then
            BT_mark(trunc, path, "depth")
            return "$truncated:depth"
        end if
        out = []
        i = 0
        for each item in v
            if i >= caps.arrayItems then
                BT_mark(trunc, path, "items")
                exit for
            end if
            ep = path + "[" + i.toStr() + "]"
            if BT_redactMatch(ep, redact) then out.push("<redacted:" + i.toStr() + ">") else out.push(BT_serialize(item, caps, ep, depth + 1, trunc, redact))
            i = i + 1
        end for
        return out
    else if t = "roSGNode" then
        return { "$node": v.id, "subtype": v.subtype() }
    else if t = "String" or t = "roString" then
        if Len(v) > caps.stringBytes then
            BT_mark(trunc, path, "string")
            return Left(v, caps.stringBytes)
        end if
        return v
    else if t = "Boolean" or t = "roBoolean" or t = "Integer" or t = "roInt" or t = "roInteger" or t = "LongInteger" or t = "roLongInteger" then
        return v
    else if t = "Float" or t = "roFloat" or t = "Double" or t = "roDouble" then
        if v <> v then return "$type:" + t
        return v
    end if
    return "$type:" + t
end function

' Fields of a node as a serializable AA; an object without getFields yields {}.
function BT_nodeFields(node as dynamic) as object
    if type(node) = "roSGNode" then
        flds = node.getFields()
        if type(flds) = "roAssociativeArray" then return flds
    end if
    return {}
end function

' Focus chain as a path of node ids from the scene down to the focused leaf ("" for an unnamed node).
function BT_focusChain(scene as dynamic) as object
    chain = []
    n = scene
    guard = 0
    while type(n) = "roSGNode" and guard < 32
        chain.push({ "id": n.id, "subtype": n.subtype() })
        c = n.focusedChild
        if type(c) <> "roSGNode" then exit while
        if c.isSameNode(n) then exit while
        n = c
        guard = guard + 1
    end while
    return chain
end function

' Replaces top-level entries of every layer, largest first, until the document fits maxBytes.
' The size is tracked by delta (entry -> 18 B marker, plus the new mark and its comma): one full FormatJson per cut was O(cuts x doc).
function BT_fit(doc as object, maxBytes as integer) as string
    json = FormatJson(doc)
    if Len(json) <= maxBytes then return json
    sizes = []
    for each lname in doc.snapshot.layers
        layer = doc.snapshot.layers[lname]
        if type(layer) = "roAssociativeArray" then
            for each k in layer
                sizes.push({ layer: lname, key: k, size: Len(FormatJson(layer[k])) })
            end for
        end if
    end for
    sizes.sortBy("size", "r")
    n = Len(json)
    for each s in sizes
        if n <= maxBytes then exit for
        t = doc.truncated.count()
        doc.snapshot.layers[s.layer][s.key] = "$truncated:bytes"
        BT_mark(doc.truncated, s.layer + "." + s.key, "bytes")
        n = n + 18 - s.size
        if doc.truncated.count() > t then n = n + Len(FormatJson(doc.truncated.peek())) + Sgn(t)
    end for
    json = FormatJson(doc)
    if Len(json) > maxBytes then
        doc.snapshot = { layers: {} }
        doc.truncated = ["*:bytes"]
        json = FormatJson(doc)
    end if
    return json
end function

' Registry layer (STA-S-T1b): the configured sections (cfg.registrySections) read as {section: {key: value}},
' so assertState reaches a value with the dotted path "registry.<section>.<key>" (the reader splits paths on dots). A value that
' parses as JSON is kept structured, anything else stays a string. Read-only (GetKeyList/Read only). No sections = invalid,
' and the layer is then not published. Redaction and caps are applied by BT_serialize on the path "registry.<section>.<key>".
function BT_registryRaw(cfg as dynamic) as dynamic
    if type(cfg) <> "roAssociativeArray" or type(cfg.registrySections) <> "roArray" then return invalid
    if cfg.registrySections.count() = 0 then return invalid
    out = {}
    ' Every value is still read on each call; only the JSON parse is reused, and only while the stored text is identical
    ' (m.btRc holds one entry per section and key, so its size is bounded by the registry itself).
    if m.btRc = invalid then m.btRc = {}
    for each name in cfg.registrySections
        if type(name) = "String" or type(name) = "roString" then
            sec = CreateObject("roRegistrySection", name)
            if sec <> invalid then
                out[name] = {}
                keys = sec.GetKeyList()
                if type(keys) = "roArray" or type(keys) = "roList" then
                    for each k in keys
                        raw = sec.Read(k)
                        parsed = invalid
                        ' only values shaped like JSON containers are parsed: ParseJson logs the offending text on failure
                        if (type(raw) = "String" or type(raw) = "roString") and (Left(raw, 1) = "{" or Left(raw, 1) = "[") then
                            hit = m.btRc[name + Chr(0) + k]
                            if hit = invalid or hit.raw <> raw then hit = { raw: raw, parsed: ParseJson(raw) } : m.btRc[name + Chr(0) + k] = hit
                            parsed = hit.parsed
                        end if
                        if parsed = invalid then parsed = raw
                        out[name][k] = parsed
                    end for
                end if
            end if
        end if
    end for
    return out
end function

' The layers published and snapshotted: {global, scene, focus, registry?}. `trunc` collects every cut.
function BT_layers(globalNode as dynamic, scene as dynamic, cfg as dynamic, trunc as object) as object
    caps = BT_capsFrom(cfg)
    redact = invalid
    if type(cfg) = "roAssociativeArray" and type(cfg.redact) = "roAssociativeArray" then redact = cfg.redact.paths
    layers = {}
    layers["focus"] = BT_serialize(BT_focusChain(scene), caps, "focus", 0, trunc, redact)
    gf = {}
    tk = {}
    fl = BT_nodeFields(globalNode)
    for each k in fl
        if Left(k, 9) = "__btTask_" then
            tk[Mid(k, 10)] = fl[k]
        else if Left(k, 4) <> "__bt" then
            gf[k] = fl[k]
        end if
    end for
    layers["global"] = BT_serialize(gf, caps, "global", 0, trunc, redact)
    if tk.count() > 0 then layers["task"] = BT_serialize(tk, caps, "task", 0, trunc, redact)
    layers["scene"] = BT_serialize(BT_nodeFields(scene), caps, "scene", 0, trunc, redact)
    reg = BT_registryRaw(cfg)
    if reg <> invalid then layers["registry"] = BT_serialize(reg, caps, "registry", 0, trunc, redact)
    return layers
end function

' The published document: {v, seq, instrumented, thread, renderMs, snapshot: {layers: {global, scene, focus, registry?}}, truncated}.
function BT_labelJson(seq as integer, globalNode as dynamic, scene as dynamic, cfg as dynamic, renderMs as integer, lastInput = invalid as dynamic) as string
    trunc = []
    layers = BT_layers(globalNode, scene, cfg, trunc)
    doc = { v: 1, seq: seq, instrumented: true, thread: "render", renderMs: renderMs, snapshot: { layers: layers }, truncated: trunc }
    if type(lastInput) = "roAssociativeArray" then doc.input = lastInput
    return BT_fit(doc, BT_pubMaxBytes(cfg))
end function
#end if
