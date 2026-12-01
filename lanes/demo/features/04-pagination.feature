Feature: Paginated, virtualised order table

  Background:
    Given the demo data is reset
    And I am on the orders screen

  Scenario: Find an order on a later page
    When I find order "ORD-0117" on any page and open it
    Then I see the order page for "ORD-0117"

  Scenario: Search narrows the table to one order
    When I search for order "ORD-0042"
    Then the only order listed is "ORD-0042"
