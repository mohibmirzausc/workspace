return {
    profile = "default",
    profiles = {
        default = {
            theme = "catppuccin",
            leading = { "workspaces" },
            center = {},
            trailing = { "system-stats" },
            priority = { "workspaces", "system-stats" },
            widgets = {
                workspaces = {
                    indicator = "pills",
                    occupiedBackground = true,
                },
            },
            workspaceBar = {
                position = "overlappingMenuBar",
                height = 40,
                fullWidth = false,
                reserveLayoutSpace = false,
                transparentBackground = false,
                barFill = "background/0.86",
                barBorder = "border",
                showItemBackgrounds = true,
                showAccentHighlights = true,
                showLabels = true,
                systemStatsButton = true,
            },
        },
    },
}
