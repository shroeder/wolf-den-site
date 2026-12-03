-- Town commissions (town-commissions.js): each week the town asks for goods from the farm, the sea, the mine and
-- the forge. Members hand them over, get paid for them, and a filled commission builds a town project and pays
-- everyone who helped.
CREATE TABLE IF NOT EXISTS mkt_town_commission (
    week DATE NOT NULL,
    slot SMALLINT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,          -- crop | fish | ore | part
    ref TEXT NOT NULL,           -- crop id, fish id, or tier number for ore/part
    need INTEGER NOT NULL,
    have INTEGER NOT NULL DEFAULT 0,
    worth INTEGER NOT NULL,      -- gold banked into the project when it fills
    filled_at TIMESTAMPTZ,
    PRIMARY KEY (week, slot)
);

CREATE TABLE IF NOT EXISTS mkt_town_commission_gift (
    week DATE NOT NULL,
    slot SMALLINT NOT NULL,
    buyer_id UUID NOT NULL,
    qty INTEGER NOT NULL DEFAULT 0,
    paid INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (week, slot, buyer_id)
);

INSERT INTO mkt_badge (slug, label, description, icon, color, sort_order, admin_only, drop_only, secret) VALUES
    ('town_commission_first', 'Town Builder', 'Helped fill a town commission',          '🧱', '#d9a35a', 146, FALSE, FALSE, FALSE),
    ('town_commission_top',   'Foreman',      'Gave the most to a filled town commission', '📐', '#7fc4ff', 147, FALSE, FALSE, FALSE)
ON CONFLICT (slug) DO UPDATE
    SET label = EXCLUDED.label, description = EXCLUDED.description, icon = EXCLUDED.icon, color = EXCLUDED.color;
