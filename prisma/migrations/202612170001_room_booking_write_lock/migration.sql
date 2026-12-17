CREATE TABLE room_booking_write_locks (
    id TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (id)
) ENGINE=InnoDB;

INSERT INTO room_booking_write_locks (id) VALUES (1);
