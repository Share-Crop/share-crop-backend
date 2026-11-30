const express = require('express');
const router = express.Router();
const pool = require('../db');

async function getFieldAreaSnapshot(client, fieldId, renterId = null) {
    const fieldResult = await client.query(
        `SELECT id, owner_id, total_area, total_area_m2, area_m2
         FROM fields
         WHERE id = $1
         FOR UPDATE`,
        [fieldId]
    );
    if (!fieldResult.rows.length) return null;

    const field = fieldResult.rows[0];
    const totalRaw = field.total_area ?? field.total_area_m2 ?? field.area_m2;
    const totalAreaM2 = totalRaw != null ? parseFloat(totalRaw) : null;
    const occResult = await client.query(
        `SELECT COALESCE(SUM(src.area_m2), 0)::numeric AS occupied_total_m2,
                COALESCE(SUM(CASE WHEN src.is_mine THEN src.area_m2 ELSE 0 END), 0)::numeric AS my_area_m2
         FROM (
           SELECT
             o.quantity::numeric AS area_m2,
             ($2::uuid IS NOT NULL AND o.buyer_id = $2) AS is_mine
           FROM orders o
           WHERE o.field_id = $1
             AND LOWER(COALESCE(o.status, '')) IN ('pending', 'active')
           UNION ALL
           SELECT
             COALESCE(rf.area_rented, 0)::numeric AS area_m2,
             ($2::uuid IS NOT NULL AND rf.renter_id = $2) AS is_mine
           FROM rented_fields rf
           WHERE rf.field_id = $1
             AND LOWER(COALESCE(rf.status, 'active')) = 'active'
             AND (rf.end_date IS NULL OR rf.end_date >= CURRENT_DATE)
         ) src`,
        [fieldId, renterId]
    );

    const occupiedTotalM2 = parseFloat(occResult.rows[0]?.occupied_total_m2) || 0;
    return {
        ...field,
        totalAreaM2: Number.isFinite(totalAreaM2) ? totalAreaM2 : null,
        occupiedTotalM2,
        availableM2: Number.isFinite(totalAreaM2) ? Math.max(0, totalAreaM2 - occupiedTotalM2) : null,
    };
}

// Get all rented fields
router.get('/', async (req, res) => {
    try {
        const allRentedFields = await pool.query('SELECT * FROM rented_fields');
        res.json(allRentedFields.rows);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
});

// Get current user's rentals (farmer's rented fields) with field details
router.get('/my-rentals', async (req, res) => {
    try {
        if (!req.user || !req.user.id) {
            return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
        }

        // Get rentals from rented_fields table (for farmers renting other farmers' fields)
        const rentedResult = await pool.query(
            `SELECT rf.*, f.name AS field_name, f.location AS field_location, f.category, f.subcategory,
                    f.price_per_m2, f.available_area, f.total_area, f.farmer_name AS owner_name,
                    f.total_production, f.total_production_unit, f.distribution_price, f.retail_price, f.app_fees, f.potential_income,
                    f.production_rate, f.production_rate_unit, f.harvest_dates, f.shipping_option
             FROM rented_fields rf
             JOIN fields f ON f.id = rf.field_id
             WHERE rf.renter_id = $1
             ORDER BY rf.start_date DESC`,
            [req.user.id]
        );

        // Also get buyer orders (for buyers who purchased field areas)
        const ordersResult = await pool.query(
            `SELECT 
                o.id, o.quantity as area_rented, o.total_price as price, o.status, o.created_at as start_date,
                o.selected_harvest_date, o.selected_harvest_label,
                f.id as field_id, f.name AS field_name, f.location AS field_location, 
                f.category, f.subcategory, f.price_per_m2, f.available_area, f.total_area,
                f.total_production, f.total_production_unit, f.distribution_price, f.retail_price, f.app_fees, f.potential_income,
                f.production_rate, f.production_rate_unit, f.harvest_dates, f.shipping_option,
                u.name AS owner_name
             FROM orders o
             JOIN fields f ON f.id = o.field_id
             LEFT JOIN users u ON f.owner_id = u.id
             WHERE o.buyer_id = $1 AND o.status IN ('pending', 'active', 'completed', 'shipped')
             ORDER BY o.created_at DESC`,
            [req.user.id]
        );

        // Combine both sources
        const allRentals = [...rentedResult.rows, ...ordersResult.rows];
        res.json(allRentals);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
});

// Get active rentals for a field (for map / owner view)
router.get('/active-by-field', async (req, res) => {
    try {
        const { field_id } = req.query;
        if (!field_id) {
            return res.status(400).json({ error: 'Bad request', message: 'field_id query is required' });
        }
        const result = await pool.query(
            `SELECT rf.* FROM rented_fields rf
             WHERE rf.field_id = $1 AND COALESCE(rf.status, 'active') = 'active' AND (rf.end_date IS NULL OR rf.end_date >= CURRENT_DATE)`,
            [field_id]
        );
        res.json(result.rows);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
});

// Get a single rented field by ID
router.get('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const rentedField = await pool.query('SELECT * FROM rented_fields WHERE id = $1', [id]);
        if (rentedField.rows.length === 0) {
            return res.status(404).json('Rented field not found');
        }
        res.json(rentedField.rows[0]);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
});

// Create a new rented field (farmer-only: farmer rents another owner's field)
router.post('/', async (req, res) => {
    const client = await pool.connect();
    try {
        if (!req.user || !req.user.id) {
            return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
        }
        const userType = (req.user.user_type || '').toLowerCase();
        if (userType !== 'farmer') {
            return res.status(403).json({ error: 'Forbidden', message: 'Only farmers can rent fields' });
        }
        const { field_id, start_date, end_date, price, area_rented } = req.body;
        const renter_id = req.user.id;
        if (!field_id) {
            return res.status(400).json({ error: 'Bad request', message: 'field_id is required' });
        }
        const areaRentedNum = area_rented != null && area_rented !== '' ? parseFloat(area_rented) : null;
        if (!(Number.isFinite(areaRentedNum) && areaRentedNum > 0)) {
            return res.status(400).json({ error: 'Bad request', message: 'area_rented must be a positive number' });
        }

        await client.query('BEGIN');
        const fieldSnapshot = await getFieldAreaSnapshot(client, field_id, renter_id);
        if (!fieldSnapshot) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Not found', message: 'Field not found' });
        }
        if (fieldSnapshot.owner_id && String(fieldSnapshot.owner_id) === String(renter_id)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Bad request', message: 'You cannot rent your own field' });
        }
        if (!(fieldSnapshot.availableM2 > 0)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Bad request', message: 'This field is fully occupied. No area is left to rent.' });
        }
        if (areaRentedNum > fieldSnapshot.availableM2 + 1e-6) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                error: 'Bad request',
                message: `Only ${Math.max(0, fieldSnapshot.availableM2).toFixed(2)}m² is available for this field.`,
            });
        }

        const newRentedField = await client.query(
            `INSERT INTO rented_fields (renter_id, field_id, start_date, end_date, price, area_rented, status) 
             VALUES ($1, $2, $3, $4, $5, $6, 'active') RETURNING *`,
            [renter_id, field_id, start_date || null, end_date || null, price != null ? Number(price) : null, areaRentedNum]
        );
        await client.query('COMMIT');
        res.status(201).json(newRentedField.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err.message);
        res.status(500).send('Server Error');
    } finally {
        client.release();
    }
});

// Update a rented field
router.put('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { renter_id, field_id, start_date, end_date, price } = req.body;
        const updateRentedField = await pool.query(
            'UPDATE rented_fields SET renter_id = $1, field_id = $2, start_date = $3, end_date = $4, price = $5 WHERE id = $6 RETURNING *',
            [renter_id, field_id, start_date, end_date, price, id]
        );
        if (updateRentedField.rows.length === 0) {
            return res.status(404).json('Rented field not found');
        }
        res.json(updateRentedField.rows[0]);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
});

// Delete a rented field
router.delete('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const deleteRentedField = await pool.query('DELETE FROM rented_fields WHERE id = $1 RETURNING *', [id]);
        if (deleteRentedField.rows.length === 0) {
            return res.status(404).json('Rented field not found');
        }
        res.json('Rented field deleted');
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
});

module.exports = router;
