const isFkConstraintError = (err) => Boolean(
    err && (
        err.code === 'ER_ROW_IS_REFERENCED_2' ||
        err.code === 'ER_ROW_IS_REFERENCED' ||
        err.errno === 1451
    )
);

module.exports = {
    isFkConstraintError
};
