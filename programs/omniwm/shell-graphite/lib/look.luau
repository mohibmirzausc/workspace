local function line(vertical, props)
    return vertical and ui.column(props) or ui.row(props)
end

return require("./skin")({
    base = 48,
    size = { text = 15, small = 12, symbol = 16, icon = 20, slot = 24, glyph = 18, barSymbol = 17, time = 15 },
    workspaceMetrics = function(_, _, m)
        return { item = 36 * m.scale, focusCue = true, separator = false, markerAlways = true }
    end,
    workspaceMarker = function(ctx, workspace, _, m, occupied)
        local focused = workspace.focused
        local size = 15 * m.scale
        local weight = if focused then "semibold" else "medium"
        local width = ctx.format.measure(workspace.name, { size = size, weight = weight })
        local label = ui.text{ text = workspace.name, size = size, weight = weight,
            color = if focused then "foreground" elseif occupied then "secondaryForeground" else "mutedForeground",
            maxWidth = if m.vertical then m.item - 8 * m.scale else nil }
        local mark = { w = if m.vertical then nil else width + 2, h = m.item,
            target = "workspace " .. workspace.id, help = omniwm.l10n("Focus workspace %@", workspace.name), label }
        if focused and not m.vertical then
            mark[#mark + 1] = ui.box{ align = "bottom", w = width + 2, h = 3 * m.scale, radius = 1.5 * m.scale,
                fill = "accent" }
        end
        return ui.stack(mark)
    end,
    workspacePill = function(pill, workspace, _, m)
        pill.gap = 6 * m.scale
        pill.radius = 8 * m.scale
        pill.border = nil
        pill.fill = nil
        pill.hover = if workspace.focused then nil else "foreground/0.06"
    end,
    windowIcon = function(icon)
        icon.radius = 5
    end,
    countBadge = function(text)
        return ui.row{ align = "bottomTrailing", dx = 3, dy = 3, h = 13, radius = 6.5, fill = "accent",
            ui.box{ w = 3, h = 1 },
            ui.text{ text = text, size = 9.5, weight = "bold", color = "accentForeground" },
            ui.box{ w = 3, h = 1 } }
    end,
    workspaceGroup = function(_, pills, _, _, m)
        pills.gap = 10 * m.scale
        return line(m.vertical, pills)
    end,
    systemStatsButton = function(ctx, glyph)
        local size = 30 * ctx.data.bar.style.height / 48
        glyph.size, glyph.weight, glyph.color = math.floor(size * 0.55), "medium", "secondaryForeground"
        return { w = size, h = size, radius = size / 2, hover = "foreground/0.1" }
    end,
})
