-- Separate database for integration/concurrency tests, so test runs never touch the dev data.
CREATE DATABASE wagering_test OWNER wagering;
