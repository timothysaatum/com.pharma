"""
Prescription Management API Endpoints
=====================================
Professional prescription handling for controlled substances and regulated pharmacy sales.

Features:
- Create and manage prescriptions from healthcare providers
- Track refills and expiration
- Search prescriptions by customer for POS checkout
- Verify prescriptions for sales processing
- Maintain audit trail for regulatory compliance
"""

from fastapi import APIRouter, Depends, HTTPException, status, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, and_, or_, text, bindparam, false, func
from sqlalchemy.exc import IntegrityError
from typing import Dict, Optional, List
from datetime import date, datetime, timezone
import uuid

from app.core.deps import get_current_user, require_any_permission, require_permission
from app.db.dependencies import get_db
from app.models.user.user_model import User
from app.models.prescriptions.prescription_model import Prescription
from app.models.customer.customer_model import Customer
from app.models.pharmacy.pharmacy_model import Organization
from app.models.sales.sales_model import Sale
from app.schemas.sales_schemas import SaleCreate
from app.schemas.base_schemas import TimestampSchema, SyncSchema
from app.utils.pagination import PaginatedResponse, Paginator, PaginationParams
from pydantic import BaseModel, Field, ConfigDict, field_validator, field_serializer, model_validator
from decimal import Decimal

router = APIRouter(prefix="/prescriptions", tags=["Prescriptions"])


def _customer_display_name(customer: Optional[Customer]) -> Optional[str]:
    if not customer:
        return None
    full_name = " ".join(
        part for part in [customer.first_name, customer.last_name] if part
    ).strip()
    return full_name or customer.phone or customer.email


# ============================================
# Schemas for Prescription Management
# ============================================

class MedicationItem(BaseModel):
    """Single medication entry in prescription"""
    drug_id: uuid.UUID
    drug_name: str
    dosage: str = Field(..., description="e.g., '500mg', '10ml'")
    frequency: str = Field(..., description="e.g., 'twice daily', 'every 8 hours'")
    duration: str = Field(..., description="e.g., '7 days', '2 weeks'")
    quantity: int = Field(..., gt=0, description="Total quantity prescribed")
    instructions: Optional[str] = None


class PrescriptionCreate(BaseModel):
    """Create a new prescription"""
    id: Optional[uuid.UUID] = Field(
        None,
        description="Optional client-generated UUID so offline-created rows keep the same id once synced",
    )
    prescription_number: str = Field(
        ...,
        description="Unique prescription number from prescriber"
    )
    customer_id: uuid.UUID = Field(..., description="Patient/customer UUID")
    branch_id: Optional[uuid.UUID] = Field(
        None,
        description="Branch/facility creating this prescription (defaults to user's assigned branch)"
    )
    
    # Prescriber information
    prescriber_name: str = Field(..., description="Doctor/healthcare provider name")
    prescriber_license: Optional[str] = Field(
        None, description="Medical license number. Optional."
    )
    prescriber_phone: Optional[str] = Field(None, description="Contact phone")
    prescriber_address: Optional[str] = Field(None, description="Practice address")
    
    # Prescription timing
    issue_date: date = Field(..., description="Date prescription was issued")
    expiry_date: date = Field(..., description="Date prescription expires")
    
    # Medications
    medications: List[MedicationItem] = Field(
        ...,
        description="Array of prescribed medications"
    )
    
    # Refills
    refills_allowed: int = Field(
        default=0,
        ge=0,
        le=10,
        description="Number of refills allowed (0-10)"
    )
    
    # Clinical info
    diagnosis: Optional[str] = None
    notes: Optional[str] = None
    special_instructions: Optional[str] = Field(
        None,
        description="e.g., 'Do not crush', 'Take with food'"
    )


class PrescriptionUpdate(BaseModel):
    """Update prescription details, medications, or status"""
    # Basic details
    prescriber_name: Optional[str] = None
    prescriber_license: Optional[str] = None
    prescriber_phone: Optional[str] = None
    prescriber_address: Optional[str] = None
    
    # Dates
    issue_date: Optional[date] = None
    expiry_date: Optional[date] = None
    
    # Medications
    medications: Optional[List[MedicationItem]] = None
    
    # Refills
    refills_allowed: Optional[int] = Field(None, ge=0, le=10)
    
    # Clinical info
    diagnosis: Optional[str] = None
    notes: Optional[str] = None
    special_instructions: Optional[str] = None
    
    # Status
    status: Optional[str] = Field(
        None,
        description="active, filled, expired, cancelled"
    )


class MedicationResponse(MedicationItem):
    """Response medication item"""
    pass


class PrescriptionResponse(TimestampSchema, SyncSchema):
    """Prescription response"""
    id: uuid.UUID
    organization_id: uuid.UUID
    branch_id: uuid.UUID
    prescription_number: str
    customer_id: uuid.UUID
    customer_name: Optional[str] = None
    
    prescriber_name: str
    prescriber_license: Optional[str] = None
    prescriber_phone: Optional[str] = None
    prescriber_address: Optional[str] = None
    
    issue_date: date
    expiry_date: date
    dispensed_count: int = Field(
        default=0,
        description="Completed sales linked to this prescription. Derived, never stored.",
    )
    last_refill_date: Optional[date] = Field(
        default=None, description="Date of the most recent refill recorded server-side"
    )
    prescriber_address: Optional[str] = Field(
        default=None, description="The prescriber's facility / practice address"
    )
    is_expired: bool = Field(..., description="True if expiry_date < today")
    
    medications: List[dict]
    diagnosis: Optional[str] = None
    notes: Optional[str] = None
    special_instructions: Optional[str] = None
    
    refills_allowed: int
    refills_remaining: int
    last_refill_date: Optional[date] = None
    
    status: str = Field(..., description="active, filled, expired, cancelled")
    
    verified_by: Optional[uuid.UUID] = None
    verified_at: Optional[datetime] = None
    renumbered_from: Optional[str] = None
    renumbered_to: Optional[str] = None
    renumbered_at: Optional[datetime] = None
    collision_survivor_id: Optional[uuid.UUID] = None
    
    model_config = ConfigDict(from_attributes=True)
    
    @model_validator(mode='before')
    @classmethod
    def map_last_synced_at(cls, data):
        """Map last_synced_at from DB model to synced_at"""
        if isinstance(data, dict) and 'last_synced_at' in data and 'synced_at' not in data:
            data['synced_at'] = data.pop('last_synced_at')
        return data


class PrescriptionSearchResponse(BaseModel):
    """Quick response for checkout search"""
    id: uuid.UUID
    branch_id: uuid.UUID
    prescription_number: str
    prescriber_name: str
    medications_count: int = Field(..., description="Number of drugs prescribed")
    issue_date: date
    expiry_date: date
    is_expired: bool
    status: str
    refills_remaining: int
    refills_allowed: int


# ============================================
# Endpoints
# ============================================

@router.post(
    "/",
    response_model=PrescriptionResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_any_permission("manage_prescriptions", "process_sales"))]
)
async def create_prescription(
    prescription_data: PrescriptionCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """
    Create a new prescription
    
    **Permissions:** manage_prescriptions
    
    **Requirements:**
    - Prescription number must be unique
    - Customer must exist and be active
    - Expiry date must be in future (or today)
    - Issue date <= expiry date
    - At least one medication required
    
    **Example:**
    ```json
    {
      "prescription_number": "RX-2026-001234",
      "customer_id": "uuid",
      "prescriber_name": "Dr. Jane Smith",
      "prescriber_license": "MD123456",
      "prescriber_phone": "+1-555-0100",
      "issue_date": "2026-05-27",
      "expiry_date": "2026-06-27",
      "medications": [
        {
          "drug_id": "uuid",
          "drug_name": "Amoxicillin",
          "dosage": "500mg",
          "frequency": "twice daily",
          "duration": "7 days",
          "quantity": 14,
          "instructions": "Take with or without food"
        }
      ],
      "refills_allowed": 2,
      "diagnosis": "Bacterial infection",
      "special_instructions": "Do not crush tablets"
    }
    ```
    """
    # Validate dates
    if prescription_data.issue_date >= prescription_data.expiry_date:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Expiry date must be after issue date"
        )
    
    if prescription_data.expiry_date < date.today():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Expiry date must be today or in the future"
        )
    
    # Verify customer exists
    cust_res = await db.execute(
        select(Customer).where(
            Customer.id == prescription_data.customer_id,
            Customer.organization_id == current_user.organization_id,
            Customer.is_deleted == False,
            Customer.is_active == True,
        )
    )
    customer = cust_res.scalar_one_or_none()
    if not customer:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Customer not found or inactive"
        )
    
    # Check duplicate prescription number
    dup_res = await db.execute(
        select(Prescription).where(
            Prescription.prescription_number == prescription_data.prescription_number,
            Prescription.organization_id == current_user.organization_id,
        )
    )
    if dup_res.scalar_one_or_none():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Prescription number '{prescription_data.prescription_number}' already exists"
        )
    
    # Resolve branch_id from request or user's assigned branches
    branch_id = prescription_data.branch_id
    if not branch_id:
        assigned = current_user.assigned_branches or []
        if not assigned:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No branch assigned to user. Branch ID is required."
            )
        branch_id = uuid.UUID(assigned[0]) if isinstance(assigned[0], str) else assigned[0]
    else:
        assigned_strs = [str(b) for b in (current_user.assigned_branches or [])]
        if str(branch_id) not in assigned_strs and not current_user.is_super_admin:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You don't have access to this branch"
            )

    # Create prescription
    medications_list = [m.model_dump() for m in prescription_data.medications]
    
    prescription = Prescription(
        id=prescription_data.id or uuid.uuid4(),
        organization_id=current_user.organization_id,
        branch_id=branch_id,
        prescription_number=prescription_data.prescription_number,
        customer_id=prescription_data.customer_id,
        prescriber_name=prescription_data.prescriber_name,
        # Canonical form is SQL NULL. `or None` means an empty string from
        # any client becomes NULL rather than a third distinct state.
        prescriber_license=prescription_data.prescriber_license or None,
        prescriber_phone=prescription_data.prescriber_phone,
        prescriber_address=prescription_data.prescriber_address,
        issue_date=prescription_data.issue_date,
        expiry_date=prescription_data.expiry_date,
        medications=medications_list,
        refills_allowed=prescription_data.refills_allowed,
        refills_remaining=prescription_data.refills_allowed,
        diagnosis=prescription_data.diagnosis,
        notes=prescription_data.notes,
        special_instructions=prescription_data.special_instructions,
        status="active",
        created_at=datetime.now(timezone.utc),
        updated_at=datetime.now(timezone.utc),
    )
    
    db.add(prescription)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Prescription number '{prescription_data.prescription_number}' already exists",
        )
    await db.refresh(prescription)
    
    return PrescriptionResponse(
        **{
            **prescription.__dict__,
            "is_expired": prescription.expiry_date < date.today(),
            "customer_name": _customer_display_name(customer),
        }
    )


@router.patch(
    "/{prescription_id}/cancel",
    response_model=PrescriptionResponse,
    dependencies=[Depends(require_permission("manage_prescriptions"))]
)
async def cancel_prescription(
    prescription_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Cancel a prescription (soft-delete — sets status to 'cancelled').

    Regulatory requirement: prescriptions must not be hard-deleted.
    Use this endpoint instead of DELETE to maintain audit trail.

    **Permissions:** manage_prescriptions
    """
    res = await db.execute(
        select(Prescription).where(
            Prescription.id == prescription_id,
            Prescription.organization_id == current_user.organization_id,
        )
    )
    prescription = res.scalar_one_or_none()
    if not prescription:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Prescription not found"
        )

    # Check branch access (facility isolation)
    assigned_strs = [str(b) for b in (current_user.assigned_branches or [])]
    if str(prescription.branch_id) not in assigned_strs and not current_user.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You don't have access to this prescription's branch"
        )

    prescription.status = "cancelled"
    prescription.notes = (
        f"Cancelled on {date.today()} by {current_user.full_name or current_user.email}."
        f"\n\n{prescription.notes or ''}".strip()
    )
    prescription.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(prescription)

    cust_res = await db.execute(
        select(Customer).where(Customer.id == prescription.customer_id)
    )
    customer = cust_res.scalar_one_or_none()

    return PrescriptionResponse(
        **{
            **prescription.__dict__,
            "is_expired": prescription.expiry_date < date.today(),
            "customer_name": _customer_display_name(customer),
        }
    )


@router.delete(
    "/{prescription_id}",
    status_code=status.HTTP_200_OK,
    dependencies=[Depends(require_permission("manage_prescriptions"))],
    description="Soft-delete a prescription. Redirects to PATCH /{id}/cancel."
)
async def delete_prescription(
    prescription_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Soft-delete a prescription (alias for PATCH /cancel).

    Sets status to 'cancelled' with a note.  Never hard-deletes — regulatory
    compliance requires prescriptions to be retained for the audit trail.
    """
    return await cancel_prescription(prescription_id, db, current_user)


async def _dispensed_counts(
    db: AsyncSession, prescription_ids: List[uuid.UUID]
) -> Dict[uuid.UUID, int]:
    """How many times each prescription was actually dispensed.

    DERIVED, not stored. The mutable `refills_remaining` counter drifts whenever
    a dispense happens where the counter is not authoritative — which is exactly
    what P1 was: the server never counted an offline dispense, so the page showed
    a prescription as untouched. A count of the linked sales cannot drift that
    way, because the sale row is the one thing every path agrees on.

    One grouped query for the whole page, never per row: this is the busiest table
    in the database and `sales.prescription_id` only became indexed in migration
    6d967f66b097. N+1 here would be a full scan of `sales` per prescription row.
    """
    if not prescription_ids:
        return {}
    rows = await db.execute(
        select(Sale.prescription_id, func.count(Sale.id))
        .where(Sale.prescription_id.in_(prescription_ids))
        # A voided or draft sale is not a dispense. Matches the counter, which is
        # only touched by completed sales.
        .where(Sale.status == "completed")
        .group_by(Sale.prescription_id)
    )
    return {row[0]: int(row[1]) for row in rows}


@router.get(
    "/",
    response_model=PaginatedResponse[PrescriptionResponse],
    dependencies=[Depends(require_any_permission("manage_prescriptions", "process_sales"))]
)
async def list_prescriptions(
    pagination: PaginationParams = Depends(),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
    customer_id: Optional[uuid.UUID] = Query(None),
    status_filter: Optional[str] = Query(None, description="Filter by status: active, filled, expired, cancelled"),
    include_expired: bool = Query(True),
    search: Optional[str] = Query(None, description="Search prescription number, prescriber, prescriber facility, or customer name"),
    branch_id: Optional[uuid.UUID] = Query(None, description="Filter by specific branch"),
):
    """
    List prescriptions for the organization.

    Used by the prescription management screen. POS still uses the
    customer-scoped search endpoint below.
    """
    conditions = [Prescription.organization_id == current_user.organization_id]

    # Scope prescriptions by user's assigned branches (facility isolation).
    # A non-elevated user with NO assigned branches must see nothing, not
    # everything — see docs/decisions/0005-purchase-order-branch-authorization-gap.md
    # for the same bug class first found (and fixed) on purchase orders.
    if not current_user.is_super_admin:
        assigned_strs = [str(b) for b in (current_user.assigned_branches or [])]
        if branch_id:
            if str(branch_id) not in assigned_strs:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="You don't have access to this branch"
                )
            conditions.append(Prescription.branch_id == branch_id)
        elif assigned_strs:
            conditions.append(Prescription.branch_id.in_(
                [uuid.UUID(b) for b in assigned_strs]
            ))
        else:
            conditions.append(false())
    elif branch_id:
        conditions.append(Prescription.branch_id == branch_id)

    if customer_id:
        conditions.append(Prescription.customer_id == customer_id)

    # No status filter means all statuses. The prescriptions screen sends
    # status_filter="" for its "All statuses" option (which the API client omits
    # from the query string), so treating an absent filter as "active" made the
    # All view hide filled/cancelled prescriptions while the active view and the
    # offline local read disagreed with it.
    if status_filter:
        conditions.append(Prescription.status == status_filter)

    if not include_expired:
        conditions.append(Prescription.expiry_date >= date.today())

    query = select(Prescription).where(and_(*conditions))

    if search:
        search_value = search.strip()
        term = f"%{search_value}%"
        query = (
            query
            .join(Customer, Customer.id == Prescription.customer_id)
            .where(
                or_(
                    Prescription.prescription_number.ilike(term),
                    Prescription.prescriber_name.ilike(term),
                    # The prescriber's facility (P2). In the SAME or_() as
                    # prescriber_name so the server query and the local one in
                    # localRead.searchPrescriptions stay equivalent — the same
                    # search string must return the same rows online or offline.
                    Prescription.prescriber_address.ilike(term),
                    Customer.first_name.ilike(term),
                    Customer.last_name.ilike(term),
                    Customer.phone.ilike(term),
                    text("""
                        EXISTS (
                            SELECT 1 FROM crr_renumber_audit audit
                            WHERE audit.table_name = 'prescriptions'
                              AND audit.loser_id = CAST(prescriptions.id AS VARCHAR)
                              AND audit.old_business_key = :audit_original_key
                        )
                    """).bindparams(audit_original_key=search_value),
                )
            )
        )

    query = query.order_by(Prescription.issue_date.desc(), Prescription.created_at.desc())
    result = await Paginator(db).paginate(query, pagination)

    customer_ids = [p.customer_id for p in result.items]
    customers = {}
    if customer_ids:
        cust_res = await db.execute(
            select(Customer).where(Customer.id.in_(customer_ids))
        )
        customers = {c.id: c for c in cust_res.scalars().all()}

    renumber_audits = {}
    if search and result.items:
        audit_result = await db.execute(text("""
            SELECT loser_id, old_business_key, new_business_key,
                   renumbered_at, winner_id
            FROM crr_renumber_audit
            WHERE table_name = 'prescriptions'
              AND old_business_key = :original_key
              AND loser_id IN :loser_ids
        """).bindparams(
            bindparam("loser_ids", expanding=True),
            original_key=search.strip(),
        ), {"loser_ids": [str(p.id) for p in result.items]})
        renumber_audits = {
            str(row.loser_id): row for row in audit_result
        }

    dispensed = await _dispensed_counts(db, [p.id for p in result.items])

    items = [
        PrescriptionResponse(
            **{
                **p.__dict__,
                "is_expired": p.expiry_date < date.today(),
                "customer_name": _customer_display_name(customers.get(p.customer_id)),
                "dispensed_count": dispensed.get(p.id, 0),
                "renumbered_from": getattr(renumber_audits.get(str(p.id)), "old_business_key", None),
                "renumbered_to": getattr(renumber_audits.get(str(p.id)), "new_business_key", None),
                "renumbered_at": getattr(renumber_audits.get(str(p.id)), "renumbered_at", None),
                "collision_survivor_id": getattr(renumber_audits.get(str(p.id)), "winner_id", None),
            }
        )
        for p in result.items
    ]

    return PaginatedResponse(
        items=items,
        total=result.total,
        page=result.page,
        page_size=result.page_size,
        total_pages=result.total_pages,
        has_next=result.has_next,
        has_prev=result.has_prev,
    )


@router.get(
    "/customer/{customer_id}",
    response_model=PaginatedResponse[PrescriptionSearchResponse],
    dependencies=[Depends(require_permission("process_sales"))]
)
async def search_customer_prescriptions(
    customer_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
    status_filter: Optional[str] = Query(None, description="Filter by status: active, filled, expired, cancelled"),
    include_expired: bool = Query(False, description="Include expired prescriptions"),
    paginate: PaginationParams = Depends(),
):
    """
    Search prescriptions for a customer (for checkout)
    
    **Permissions:** process_sales
    
    **Use Case:** During POS checkout, search for active prescriptions to use for Rx drugs
    
    **Query Parameters:**
    - `status_filter`: Filter by status (optional)
    - `include_expired`: Include expired prescriptions (default: false)
    
    **Returns:** List of prescriptions with quick info for selection
    
    **Example Response:**
    ```json
    {
      "items": [
        {
          "id": "uuid",
          "prescription_number": "RX-2026-001234",
          "prescriber_name": "Dr. Jane Smith",
          "medications_count": 2,
          "issue_date": "2026-05-27",
          "expiry_date": "2026-06-27",
          "is_expired": false,
          "status": "active",
          "refills_remaining": 2,
          "refills_allowed": 2
        }
      ],
      "total": 1,
      "page": 1,
      "size": 10
    }
    ```
    """
    # Verify customer exists
    cust_res = await db.execute(
        select(Customer).where(
            Customer.id == customer_id,
            Customer.organization_id == current_user.organization_id,
            Customer.is_deleted == False,
        )
    )
    customer = cust_res.scalar_one_or_none()
    if not customer:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Customer not found"
        )
    
    # Build query
    conditions = [
        Prescription.customer_id == customer_id,
        Prescription.organization_id == current_user.organization_id,
    ]

    # Scope by user's assigned branches (facility isolation). A non-elevated
    # user with NO assigned branches must see nothing, not every branch's
    # prescriptions for this customer — see docs/decisions/0005.
    if not current_user.is_super_admin:
        assigned_strs = [str(b) for b in (current_user.assigned_branches or [])]
        if assigned_strs:
            conditions.append(Prescription.branch_id.in_(
                [uuid.UUID(b) for b in assigned_strs]
            ))
        else:
            conditions.append(false())

    if not include_expired:
        conditions.append(Prescription.expiry_date >= date.today())
    
    if status_filter:
        conditions.append(Prescription.status == status_filter)
    
    result = await Paginator(db).paginate(
        select(Prescription)
        .where(and_(*conditions))
        .order_by(Prescription.issue_date.desc()),
        paginate,
    )
    prescriptions = result.items
    
    items = [
        PrescriptionSearchResponse(
            id=p.id,
            branch_id=p.branch_id,
            prescription_number=p.prescription_number,
            prescriber_name=p.prescriber_name,
            medications_count=len(p.medications),
            issue_date=p.issue_date,
            expiry_date=p.expiry_date,
            is_expired=p.expiry_date < date.today(),
            status=p.status,
            refills_remaining=p.refills_remaining,
            refills_allowed=p.refills_allowed,
        )
        for p in prescriptions
    ]
    
    return PaginatedResponse(
        items=items,
        total=result.total,
        page=result.page,
        page_size=result.page_size,
        total_pages=result.total_pages,
        has_next=result.has_next,
        has_prev=result.has_prev,
    )


@router.get(
    "/{prescription_id}",
    response_model=PrescriptionResponse,
)
async def get_prescription(
    prescription_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_any_permission("manage_prescriptions", "process_sales")),
):
    """
    Get prescription details
    
    **Returns:** Full prescription with all medications and details
    """
    res = await db.execute(
        select(Prescription).where(
            Prescription.id == prescription_id,
            Prescription.organization_id == current_user.organization_id,
        )
    )
    prescription = res.scalar_one_or_none()
    if not prescription:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Prescription not found"
        )

    # Check branch access (facility isolation)
    assigned_strs = [str(b) for b in (current_user.assigned_branches or [])]
    if str(prescription.branch_id) not in assigned_strs and not current_user.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You don't have access to this prescription's branch"
        )
    
    # Get customer name
    cust_res = await db.execute(
        select(Customer).where(Customer.id == prescription.customer_id)
    )
    customer = cust_res.scalar_one_or_none()

    dispensed_count = await _dispensed_counts(db, [prescription.id])
    
    return PrescriptionResponse(
        **{
            **prescription.__dict__,
            "dispensed_count": dispensed_count.get(prescription.id, 0),
            "is_expired": prescription.expiry_date < date.today(),
            "customer_name": _customer_display_name(customer),
        }
    )


@router.patch(
    "/{prescription_id}",
    response_model=PrescriptionResponse,
    dependencies=[Depends(require_permission("manage_prescriptions"))]
)
async def update_prescription(
    prescription_id: uuid.UUID,
    update_data: PrescriptionUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Update prescription details, medications, or status.
    
    **Permissions:** manage_prescriptions
    
    **Editable Fields:**
    - Prescriber details (name, license, phone, address)
    - Issue and expiry dates
    - Medications (full replacement)
    - Refills allowed
    - Clinical info (diagnosis, notes, instructions)
    - Status (active, filled, expired, cancelled)
    
    **Example - Edit medications:**
    ```json
    {
      "medications": [
        {
          "drug_id": "uuid",
          "drug_name": "Amoxicillin",
          "dosage": "500mg",
          "frequency": "twice daily",
          "duration": "7 days",
          "quantity": 14
        }
      ]
    }
    ```
    
    **Example - Change status:**
    ```json
    {
      "status": "filled",
      "notes": "Dispensed on 2026-05-27"
    }
    ```
    """
    res = await db.execute(
        select(Prescription).where(
            Prescription.id == prescription_id,
            Prescription.organization_id == current_user.organization_id,
        )
    )
    prescription = res.scalar_one_or_none()
    if not prescription:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Prescription not found"
        )

    # Check branch access (facility isolation)
    assigned_strs = [str(b) for b in (current_user.assigned_branches or [])]
    if str(prescription.branch_id) not in assigned_strs and not current_user.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You don't have access to this prescription's branch"
        )
    
    # Validate dates if being updated
    issue_date = update_data.issue_date or prescription.issue_date
    expiry_date = update_data.expiry_date or prescription.expiry_date
    
    if issue_date >= expiry_date:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Expiry date must be after issue date"
        )
    
    if expiry_date < date.today():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Expiry date must be today or in the future"
        )
    
    # Update basic fields
    if update_data.prescriber_name is not None:
        prescription.prescriber_name = update_data.prescriber_name
    
    if update_data.prescriber_license is not None:
        prescription.prescriber_license = update_data.prescriber_license
    
    if update_data.prescriber_phone is not None:
        prescription.prescriber_phone = update_data.prescriber_phone
    
    if update_data.prescriber_address is not None:
        prescription.prescriber_address = update_data.prescriber_address
    
    if update_data.issue_date is not None:
        prescription.issue_date = update_data.issue_date
    
    if update_data.expiry_date is not None:
        prescription.expiry_date = update_data.expiry_date
    
    # Update medications if provided
    if update_data.medications is not None:
        if len(update_data.medications) == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="At least one medication is required"
            )
        medications_list = [m.model_dump() for m in update_data.medications]
        prescription.medications = medications_list
    
    # Update refills — adjust remaining proportionally (used = allowed - remaining stays constant)
    if update_data.refills_allowed is not None:
        used = prescription.refills_allowed - prescription.refills_remaining
        if update_data.refills_allowed < used:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"Cannot set refills allowed to {update_data.refills_allowed}; "
                    f"{used} refill(s) already used"
                ),
            )
        prescription.refills_allowed = update_data.refills_allowed
        prescription.refills_remaining = max(0, update_data.refills_allowed - used)
    
    # Update clinical info
    if update_data.diagnosis is not None:
        prescription.diagnosis = update_data.diagnosis
    
    if update_data.notes is not None:
        prescription.notes = update_data.notes
    
    if update_data.special_instructions is not None:
        prescription.special_instructions = update_data.special_instructions
    
    # Update status — validate against allowed values
    _VALID_PRESCRIPTION_STATUSES = {"active", "filled", "expired", "cancelled"}
    if update_data.status is not None:
        if update_data.status not in _VALID_PRESCRIPTION_STATUSES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"Invalid status '{update_data.status}'. "
                    f"Must be one of: {', '.join(sorted(_VALID_PRESCRIPTION_STATUSES))}."
                ),
            )
        prescription.status = update_data.status
    
    prescription.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(prescription)
    
    # Get customer name
    cust_res = await db.execute(
        select(Customer).where(Customer.id == prescription.customer_id)
    )
    customer = cust_res.scalar_one_or_none()
    
    return PrescriptionResponse(
        **{
            **prescription.__dict__,
            "is_expired": prescription.expiry_date < date.today(),
            "customer_name": _customer_display_name(customer),
        }
    )


@router.post(
    "/{prescription_id}/refill",
    response_model=PrescriptionResponse,
    dependencies=[Depends(require_permission("process_sales"))]
)
async def use_prescription_refill(
    prescription_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Decrement refills when prescription is used in a sale
    
    **Automatically called by:** SalesService.process_sale()
    
    **Validation:**
    - Status must be 'active'
    - Expiry date must be in future
    - refills_remaining > 0
    
    **Effect:** Decrements refills_remaining by 1
    
    **Returns:** Updated prescription
    """
    res = await db.execute(
        select(Prescription).where(
            Prescription.id == prescription_id,
            Prescription.organization_id == current_user.organization_id,
        )
    )
    prescription = res.scalar_one_or_none()
    if not prescription:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Prescription not found"
        )

    # Check branch access (facility isolation)
    assigned_strs = [str(b) for b in (current_user.assigned_branches or [])]
    if str(prescription.branch_id) not in assigned_strs and not current_user.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You don't have access to this prescription's branch"
        )
    
    # Validation
    if prescription.status != "active":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Prescription is {prescription.status}. Only active prescriptions can be used."
        )
    
    if date.today() > prescription.expiry_date:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Prescription expired on {prescription.expiry_date}"
        )
    
    if prescription.refills_remaining <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No refills remaining on this prescription"
        )
    
    # Decrement refills
    prescription.refills_remaining -= 1
    prescription.last_refill_date = date.today()
    
    # Auto-update status if all refills used
    if prescription.refills_remaining == 0:
        prescription.status = "filled"
    
    prescription.verified_by = current_user.id
    prescription.verified_at = datetime.now(timezone.utc)
    prescription.updated_at = datetime.now(timezone.utc)
    
    await db.commit()
    await db.refresh(prescription)
    
    # Get customer name
    cust_res = await db.execute(
        select(Customer).where(Customer.id == prescription.customer_id)
    )
    customer = cust_res.scalar_one_or_none()
    
    return PrescriptionResponse(
        **{
            **prescription.__dict__,
            "is_expired": prescription.expiry_date < date.today(),
            "customer_name": _customer_display_name(customer),
        }
    )
